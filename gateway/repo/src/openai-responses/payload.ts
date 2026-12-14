import {
  validateStoredOpenAIResponsesBlobHash,
  type OpenAIResponsesSpillHasher,
} from './hash.ts';
import { gunzipBytes, gzipBytes } from '../gzip.ts';
import type { StoredOpenAIResponsesItemPayload } from '../types.ts';
import { getFileStore, sha256Hex, type FileStore } from '@floway-dev/platform';
import {
  createLazyText,
  decodeCanonicalBase64,
  decodeForgivingBase64,
  encodeBase64,
  encodeBase64url,
  isLazyText,
  isRawNumber,
  unspillLazyText,
  matchInlineDataUrlPrefix,
  type ExternalBlobEncoding,
  type ExternalBlobRef,
  type LazyText,
  type LazyTextChunk,
} from '@floway-dev/protocols/common';

export const BLOB_SPILL_THRESHOLD_BYTES = 32 * 1024;

// Caps the JSON descriptor written into D1's `payload_json` column. Large leaf
// strings spill as external blobs; this cap only triggers when the remaining
// inline descriptor exceeds the limit.
const INLINE_PAYLOAD_LIMIT_BYTES = 64 * 1024;
const MAX_INLINE_DATA_URL_HEADER_CHARS = 256;
const URL_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]{0,63}:(?:\/\/)?/;
const OPENAI_RESPONSES_ITEMS_FILE_ROOT = 'responses-items/v3/objects/';
const OPENAI_RESPONSES_ITEM_BLOBS_FILE_ROOT = 'responses-items/v3/blobs/';
const LAZY_TEXT_SENTINEL_KEY = '$flowayLazyText';
const ESCAPED_OBJECT_SENTINEL_KEY = '$flowayEscaped';
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

// Keys kept inline because downstream stages parse or unwrap them synchronously
// (`function_call.arguments` semantic JSON, opaque affinity carriers).
const NON_SPILLED_KEYS: ReadonlySet<string> = new Set([
  'arguments',
  'encrypted_content',
  'fingerprint',
]);

type StoredOpenAIResponsesPayloadJson =
  | {
    version: 3;
    storage: 'inline';
    encoding: 'gzip';
    sha256: string;
    payload: string;
  }
  | {
    version: 3;
    storage: 'file';
    encoding: 'gzip';
    sha256: string;
    byteLength: number;
  };

interface SerializedBlobChunk {
  readonly k: string;
  readonly e: ExternalBlobEncoding;
  readonly rb: number;
  readonly tb: number;
  readonly jb: number;
  readonly s: string;
  readonly ph: string;
}

type SerializedLazyTextChunk = string | SerializedBlobChunk;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface PreparedStoredOpenAIResponsesBlob {
  readonly blobIndex: number;
  readonly fileKey: string;
  readonly body: Uint8Array;
}

export interface PreparedStoredOpenAIResponsesPayload {
  readonly payloadJson: string;
  readonly skeletonSha256: string;
  readonly file: { readonly key: string; readonly body: Uint8Array } | null;
  readonly blobs: readonly PreparedStoredOpenAIResponsesBlob[];
}

interface SpillContext {
  readonly apiKeyHash: string;
  readonly itemScopeHash: string;
  readonly spillHasher: OpenAIResponsesSpillHasher;
  readonly fileStore: FileStore;
  readonly blobs: PreparedStoredOpenAIResponsesBlob[];
}

const makeBlobFileKey = (
  ctx: SpillContext,
  sha256: string,
  encoding: ExternalBlobEncoding,
): string => {
  const ext = encoding === 'base64-binary' ? 'bin' : 'txt';
  return `${OPENAI_RESPONSES_ITEM_BLOBS_FILE_ROOT}${ctx.apiKeyHash}/${ctx.itemScopeHash}/${sha256}-${randomFileSuffix()}.${ext}`;
};

const appendSerializedChunk = (
  out: SerializedLazyTextChunk[],
  chunk: SerializedLazyTextChunk,
): void => {
  if (typeof chunk === 'string') {
    if (chunk.length === 0) return;
    const prev = out.at(-1);
    if (typeof prev === 'string') {
      out[out.length - 1] = prev + chunk;
    } else {
      out.push(chunk);
    }
    return;
  }
  out.push(chunk);
};

// Computes exact JSON-escaped UTF-8 byte length of well-formed UTF-8 bytes for
// streaming HTTP `Content-Length` framing (`lazy-json.ts`). Per ECMA-262
// QuoteJSONString, only ASCII bytes `"` (0x22), `\` (0x5c), and control bytes
// `< 0x20` expand; UTF-8 multi-byte sequences never contain bytes `< 0x80`.
const jsonEscapedUtf8ByteLength = (utf8Bytes: Uint8Array): number => {
  let extra = 0;
  for (let i = 0; i < utf8Bytes.byteLength; i++) {
    const b = utf8Bytes[i]!;
    if (b < 0x20) {
      extra += (b === 0x08 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d) ? 1 : 5;
    } else if (b === 0x22 || b === 0x5c) {
      extra += 1;
    }
  }
  return utf8Bytes.byteLength + extra;
};

const spillBase64Bytes = async (
  ctx: SpillContext,
  base64: string,
  bytes: Uint8Array,
): Promise<SerializedBlobChunk> => {
  const sha256 = await sha256Hex(bytes);
  const textHash = ctx.spillHasher.digestText(base64);
  const fileKey = makeBlobFileKey(ctx, sha256, 'base64-binary');
  ctx.blobs.push({ blobIndex: ctx.blobs.length, fileKey, body: bytes });
  return {
    k: fileKey,
    e: 'base64-binary',
    rb: bytes.byteLength,
    tb: base64.length,
    jb: base64.length,
    s: sha256,
    ph: textHash,
  };
};

const spillUtf8Text = async (
  ctx: SpillContext,
  utf8Bytes: Uint8Array,
): Promise<SerializedBlobChunk> => {
  const sha256 = await sha256Hex(utf8Bytes);
  const textHash = ctx.spillHasher.digestBytes(utf8Bytes);
  const fileKey = makeBlobFileKey(ctx, sha256, 'utf8');
  ctx.blobs.push({ blobIndex: ctx.blobs.length, fileKey, body: utf8Bytes });
  return {
    k: fileKey,
    e: 'utf8',
    rb: utf8Bytes.byteLength,
    tb: utf8Bytes.byteLength,
    jb: jsonEscapedUtf8ByteLength(utf8Bytes),
    s: sha256,
    ph: textHash,
  };
};

const extractInlineUrlPrefix = (value: string): string | null => {
  if (value.length >= 5 && value.slice(0, 5).toLowerCase() === 'data:') {
    const comma = value.indexOf(',');
    if (comma !== -1 && comma < MAX_INLINE_DATA_URL_HEADER_CHARS) {
      return value.slice(0, comma + 1);
    }
    return value.slice(0, 5);
  }
  const schemeMatch = URL_SCHEME_PREFIX.exec(value);
  return schemeMatch === null ? null : schemeMatch[0];
};

const trySpillStringToChunks = async (
  value: string,
  ctx: SpillContext,
): Promise<SerializedLazyTextChunk[] | null> => {
  // Fast lower-bound guard: each UTF-16 code unit encodes to at most 3 UTF-8 bytes.
  if (value.length * 3 < BLOB_SPILL_THRESHOLD_BYTES) return null;

  const dataUrl = matchInlineDataUrlPrefix(value);
  if (dataUrl !== null && typeof dataUrl.rest === 'string' && dataUrl.rest.length >= BLOB_SPILL_THRESHOLD_BYTES) {
    const decoded = decodeCanonicalBase64(dataUrl.rest);
    if (decoded !== null) {
      const blob = await spillBase64Bytes(ctx, dataUrl.rest, decoded);
      return [dataUrl.header, blob];
    }
  }

  if (value.length >= BLOB_SPILL_THRESHOLD_BYTES) {
    const decoded = decodeCanonicalBase64(value);
    if (decoded !== null) {
      const blob = await spillBase64Bytes(ctx, value, decoded);
      return [blob];
    }
  }

  if (!value.isWellFormed()) return null;

  const utf8Bytes = encoder.encode(value);
  if (utf8Bytes.byteLength < BLOB_SPILL_THRESHOLD_BYTES) return null;

  // Preserve short `data:` headers and RFC 3986 URL schemes inline so
  // downstream `isDataURL` / `urlScheme` / image checks work in O(1) without
  // reading the spilled UTF-8 blob.
  const prefix = extractInlineUrlPrefix(value);
  if (prefix !== null && prefix.length < value.length) {
    const tail = value.slice(prefix.length);
    const tailUtf8 = encoder.encode(tail);
    const blob = await spillUtf8Text(ctx, tailUtf8);
    return [prefix, blob];
  }

  const blob = await spillUtf8Text(ctx, utf8Bytes);
  return [blob];
};

const encodeLazyText = async (
  lazy: LazyText,
  ctx: SpillContext,
  allowSpill: boolean,
): Promise<unknown> => {
  if (!allowSpill) {
    return await unspillLazyText(lazy, ctx.fileStore);
  }

  const encodedChunks: SerializedLazyTextChunk[] = [];
  for (const chunk of lazy.chunks) {
    if (chunk.kind === 'inline') {
      const spilled = await trySpillStringToChunks(chunk.text, ctx);
      if (spilled !== null) {
        for (const entry of spilled) appendSerializedChunk(encodedChunks, entry);
      } else {
        appendSerializedChunk(encodedChunks, chunk.text);
      }
      continue;
    }

    const existing = chunk.blob;
    const bytes = await ctx.fileStore.get(existing.fileKey);
    if (bytes === null) {
      throw new Error(`External lazy-text blob missing while re-staging: ${existing.fileKey}`);
    }
    if (bytes.byteLength !== existing.rawByteLength) {
      throw new Error(
        `External lazy-text blob size mismatch while re-staging ${existing.fileKey}: expected ${existing.rawByteLength}, got ${bytes.byteLength}`,
      );
    }
    const actualSha256 = await sha256Hex(bytes);
    if (actualSha256 !== existing.sha256) {
      throw new Error(`External lazy-text blob hash mismatch while re-staging: ${existing.fileKey}`);
    }
    if (existing.textHash === undefined) {
      throw new Error(`External lazy-text blob missing textHash while re-staging: ${existing.fileKey}`);
    }
    assertValidBlobLengthsAndHash(
      existing.fileKey,
      existing.encoding,
      existing.rawByteLength,
      existing.textByteLength,
      existing.jsonEscapedByteLength,
      existing.textHash,
    );
    const newFileKey = makeBlobFileKey(ctx, existing.sha256, existing.encoding);
    ctx.blobs.push({ blobIndex: ctx.blobs.length, fileKey: newFileKey, body: bytes });
    appendSerializedChunk(encodedChunks, {
      k: newFileKey,
      e: existing.encoding,
      rb: existing.rawByteLength,
      tb: existing.textByteLength,
      jb: existing.jsonEscapedByteLength,
      s: existing.sha256,
      ph: existing.textHash,
    });
  }

  return { [LAZY_TEXT_SENTINEL_KEY]: encodedChunks };
};

const encodeItemValue = async (
  value: unknown,
  ctx: SpillContext,
  allowSpill: boolean,
): Promise<unknown> => {
  if (typeof value === 'string') {
    if (!allowSpill) return value;
    const spilled = await trySpillStringToChunks(value, ctx);
    return spilled === null ? value : { [LAZY_TEXT_SENTINEL_KEY]: spilled };
  }
  if (isLazyText(value)) {
    return await encodeLazyText(value, ctx, allowSpill);
  }
  if (value === null || typeof value !== 'object' || isRawNumber(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const entry of value) {
      out.push(await encodeItemValue(entry, ctx, allowSpill));
    }
    return out;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const entry = record[key];
    if (entry === undefined) continue;
    const childAllowSpill = allowSpill && !NON_SPILLED_KEYS.has(key);
    out[key] = await encodeItemValue(entry, ctx, childAllowSpill);
  }
  const outKeys = Object.keys(out);
  if (
    outKeys.length === 1
    && (outKeys[0] === LAZY_TEXT_SENTINEL_KEY || outKeys[0] === ESCAPED_OBJECT_SENTINEL_KEY)
  ) {
    return { [ESCAPED_OBJECT_SENTINEL_KEY]: out };
  }
  return out;
};

export const prepareStoredOpenAIResponsesPayload = async (
  id: string,
  apiKeyId: string,
  payload: StoredOpenAIResponsesItemPayload,
  spillHasher: OpenAIResponsesSpillHasher,
  fileStore: FileStore = getFileStore(),
): Promise<PreparedStoredOpenAIResponsesPayload> => {
  const [apiKeyHash, itemScopeHash] = await Promise.all([
    sha256Hex(encoder.encode(apiKeyId)),
    // Producer IDs are opaque and may contain separators or unbounded text, so
    // only their API-key-scoped digest is allowed into the object path.
    sha256Hex(encoder.encode(`${apiKeyId}\0${id}`)),
  ]);
  const ctx: SpillContext = {
    apiKeyHash,
    itemScopeHash,
    spillHasher,
    fileStore,
    blobs: [],
  };

  const encodedItem = await encodeItemValue(payload.item, ctx, true);
  const rawBytes = encoder.encode(JSON.stringify({ item: encodedItem }));
  const gzippedBytes = await gzipBytes(rawBytes);
  const skeletonSha256 = await sha256Hex(gzippedBytes);

  const inlineJson = JSON.stringify({
    version: 3,
    storage: 'inline',
    encoding: 'gzip',
    sha256: skeletonSha256,
    payload: encodeBase64(gzippedBytes),
  } satisfies StoredOpenAIResponsesPayloadJson);
  if (encoder.encode(inlineJson).byteLength <= INLINE_PAYLOAD_LIMIT_BYTES) {
    return {
      payloadJson: inlineJson,
      skeletonSha256,
      file: null,
      blobs: ctx.blobs,
    };
  }

  // File body holds the gzipped skeleton bytes; `payload_file_key` stores the
  // object key outside `payload_json`.
  const key = `${OPENAI_RESPONSES_ITEMS_FILE_ROOT}${apiKeyHash}/${itemScopeHash}/${skeletonSha256}-${randomFileSuffix()}.gz`;
  const payloadJson = JSON.stringify({
    version: 3,
    storage: 'file',
    encoding: 'gzip',
    sha256: skeletonSha256,
    byteLength: gzippedBytes.byteLength,
  } satisfies StoredOpenAIResponsesPayloadJson);
  return {
    payloadJson,
    skeletonSha256,
    file: { key, body: gzippedBytes },
    blobs: ctx.blobs,
  };
};

export const writePreparedStoredOpenAIResponsesPayload = async (
  prepared: PreparedStoredOpenAIResponsesPayload,
  fileStore: FileStore = getFileStore(),
): Promise<void> => {
  await Promise.all([
    ...(prepared.file === null ? [] : [fileStore.put(prepared.file.key, prepared.file.body)]),
    ...prepared.blobs.map(blob => fileStore.put(blob.fileKey, blob.body)),
  ]);
};

export const parseStoredOpenAIResponsesPayload = async (
  id: string,
  raw: string,
  fileKey: string | null,
  fileStore: FileStore = getFileStore(),
): Promise<StoredOpenAIResponsesItemPayload | null> => {
  const descriptor = parseDescriptor(id, raw);
  if (descriptor === null) return null;

  if (descriptor.storage === 'inline') {
    if (fileKey !== null) throw new Error(`Inline OpenAI Responses payload unexpectedly owns a file for id=${id}`);
    const bytes = decodeForgivingBase64(descriptor.payload);
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== descriptor.sha256) {
      throw new Error(`Stored OpenAI Responses inline payload hash mismatch for id=${id}`);
    }
    return parseSkeletonPayloadJson(id, await ungzipToString(bytes));
  }

  if (fileKey === null) throw new Error(`Stored OpenAI Responses payload file key missing for id=${id}`);
  const body = await fileStore.get(fileKey);
  if (body === null) throw new Error(`Stored OpenAI Responses payload file missing for id=${id}`);
  if (body.byteLength !== descriptor.byteLength) {
    throw new Error(`Stored OpenAI Responses payload file size mismatch for id=${id}`);
  }
  const actualHash = await sha256Hex(body);
  if (actualHash !== descriptor.sha256) {
    throw new Error(`Stored OpenAI Responses payload file hash mismatch for id=${id}`);
  }

  return parseSkeletonPayloadJson(id, await ungzipToString(body));
};

const assertValidBlobLengthsAndHash = (
  label: string,
  encoding: ExternalBlobEncoding,
  rawByteLength: number,
  textByteLength: number,
  jsonEscapedByteLength: number,
  textHash: string,
): void => {
  if (
    !Number.isSafeInteger(rawByteLength) || rawByteLength < 0
    || !Number.isSafeInteger(textByteLength) || textByteLength < 0
    || !Number.isSafeInteger(jsonEscapedByteLength) || jsonEscapedByteLength < 0
  ) {
    throw new Error(`Invalid lazy-text blob lengths for ${label}`);
  }
  if (encoding === 'base64-binary' && (textByteLength !== Math.ceil(rawByteLength / 3) * 4 || jsonEscapedByteLength !== textByteLength)) {
    throw new Error(`Inconsistent base64-binary blob lengths for ${label}`);
  }
  if (encoding === 'utf8' && (rawByteLength !== textByteLength || jsonEscapedByteLength < textByteLength)) {
    throw new Error(`Inconsistent utf8 blob lengths for ${label}`);
  }
  try {
    validateStoredOpenAIResponsesBlobHash(textHash, textByteLength);
  } catch (cause) {
    throw new Error(`Invalid lazy-text blob hash for ${label}`, { cause });
  }
};

const parseBlobRef = (id: string, value: unknown): ExternalBlobRef => {
  if (!isRecord(value)) {
    throw new Error(`Invalid lazy-text blob entry in OpenAI Responses payload for id=${id}`);
  }
  const { k, e, rb, tb, jb, s, ph } = value;
  if (
    typeof k !== 'string'
    || k.length === 0
    || (e !== 'utf8' && e !== 'base64-binary')
    || typeof rb !== 'number'
    || typeof tb !== 'number'
    || typeof jb !== 'number'
    || typeof s !== 'string'
    || !SHA256_HEX_PATTERN.test(s)
    || typeof ph !== 'string'
  ) {
    throw new Error(`Invalid lazy-text blob metadata in OpenAI Responses payload for id=${id}`);
  }
  assertValidBlobLengthsAndHash(`OpenAI Responses payload id=${id}`, e, rb, tb, jb, ph);
  return {
    fileKey: k,
    encoding: e,
    rawByteLength: rb,
    textByteLength: tb,
    jsonEscapedByteLength: jb,
    sha256: s,
    textHash: ph,
  };
};

const decodeLazyTextSentinel = (id: string, rawChunks: unknown): LazyText => {
  if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
    throw new Error(`Invalid lazy-text sentinel in OpenAI Responses payload for id=${id}`);
  }
  const chunks: LazyTextChunk[] = [];
  for (const entry of rawChunks) {
    if (typeof entry === 'string') {
      chunks.push({ kind: 'inline', text: entry });
    } else {
      chunks.push({ kind: 'blob', blob: parseBlobRef(id, entry) });
    }
  }
  const value = createLazyText(chunks);
  if (!isLazyText(value)) {
    throw new Error(`Lazy-text sentinel contains no external blobs for id=${id}`);
  }
  return value;
};

const decodeSkeletonValue = (id: string, value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(entry => decodeSkeletonValue(id, entry));

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1) {
    if (keys[0] === LAZY_TEXT_SENTINEL_KEY) {
      return decodeLazyTextSentinel(id, record[LAZY_TEXT_SENTINEL_KEY]);
    }
    if (keys[0] === ESCAPED_OBJECT_SENTINEL_KEY) {
      const inner = record[ESCAPED_OBJECT_SENTINEL_KEY];
      if (!isRecord(inner)) {
        throw new Error(`Invalid escaped object sentinel in OpenAI Responses payload for id=${id}`);
      }
      const out: Record<string, unknown> = {};
      for (const innerKey of Object.keys(inner)) {
        out[innerKey] = decodeSkeletonValue(id, inner[innerKey]);
      }
      return out;
    }
  }

  const out: Record<string, unknown> = {};
  for (const key of keys) {
    out[key] = decodeSkeletonValue(id, record[key]);
  }
  return out;
};

const parseSkeletonPayloadJson = (id: string, json: string): StoredOpenAIResponsesItemPayload => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (cause) {
    throw new Error(`Malformed stored OpenAI Responses payload JSON for id=${id}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  if (!isRecord(parsed) || !Object.hasOwn(parsed, 'item')) {
    throw new Error(`Invalid stored OpenAI Responses payload for id=${id}`);
  }
  return { item: decodeSkeletonValue(id, parsed.item) };
};

const parseDescriptor = (id: string, raw: string): StoredOpenAIResponsesPayloadJson | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(`Malformed responses_items.payload_json JSON for id=${id}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }

  if (!isRecord(parsed)) throw new Error(`Invalid responses_items.payload_json for id=${id}`);
  // Pre-v3 rows (or any non-v3 format) are treated as absent/expired so v3
  // overwrites them cleanly without carrying legacy compatibility readers.
  if (parsed.version !== 3) return null;

  if (parsed.storage === 'inline') {
    if (
      parsed.encoding === 'gzip'
      && typeof parsed.payload === 'string'
      && typeof parsed.sha256 === 'string'
      && SHA256_HEX_PATTERN.test(parsed.sha256)
    ) {
      return {
        version: 3,
        storage: 'inline',
        encoding: 'gzip',
        sha256: parsed.sha256,
        payload: parsed.payload,
      };
    }
  }
  if (
    parsed.storage === 'file'
    && parsed.encoding === 'gzip'
    && typeof parsed.sha256 === 'string'
    && SHA256_HEX_PATTERN.test(parsed.sha256)
    && typeof parsed.byteLength === 'number'
    && Number.isSafeInteger(parsed.byteLength)
    && parsed.byteLength >= 0
  ) {
    return {
      version: 3,
      storage: 'file',
      encoding: 'gzip',
      sha256: parsed.sha256,
      byteLength: parsed.byteLength,
    };
  }
  throw new Error(`Invalid responses_items.payload_json for id=${id} (storage=${typeof parsed.storage === 'string' ? parsed.storage : 'unknown'}, encoding=${typeof parsed.encoding === 'string' ? parsed.encoding : 'absent'})`);
};

const ungzipToString = async (bytes: Uint8Array): Promise<string> =>
  decoder.decode(await gunzipBytes(bytes));

const randomFileSuffix = (): string => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return encodeBase64url(bytes);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

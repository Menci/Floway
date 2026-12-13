import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { gunzipBytes, gzipBytes } from './gzip.ts';
import type { StoredOpenAIResponsesItemPayload } from './types.ts';
import { getFileStore, sha256Hex, type FileStore } from '@floway-dev/platform';
import {
  createPolyHasher,
  hashUtf8String,
  type PolyHashDigest,
  type PolyHashKey,
} from '@floway-dev/poly-hash';
import {
  createLazyText,
  decodeCanonicalBase64,
  decodeForgivingBase64,
  encodeBase64,
  encodeBase64url,
  isLazyText,
  isRawNumber,
  matchInlineDataUrlPrefix,
  materializeLazyText,
  writeJsonStringContent,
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
const OPENAI_RESPONSES_ITEMS_FILE_ROOT = 'responses-items/v2/objects/';
const OPENAI_RESPONSES_ITEM_BLOBS_FILE_ROOT = 'responses-items/v2/blobs/';
const LAZY_TEXT_SENTINEL_KEY = '$flowayLazyText';
const ESCAPED_OBJECT_SENTINEL_KEY = '$flowayEscaped';
const POLY130_PRIME = (1n << 130n) - 5n;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const POLY_HASH_HEX_PATTERN = /^[0-9a-f]{1,33}$/;

// Keys kept inline because downstream stages parse or unwrap them synchronously
// (`function_call.arguments` semantic JSON, opaque affinity carriers).
export const OPENAI_RESPONSES_NON_SPILLED_KEYS: ReadonlySet<string> = new Set([
  'arguments',
  'encrypted_content',
  'fingerprint',
]);

export interface StreamingSha256 {
  update(chunk: Uint8Array): void;
  digestHex(): string;
}

export const createStreamingSha256 = (): StreamingSha256 => {
  const hash = sha256.create();
  return {
    update(chunk: Uint8Array): void {
      if (chunk.byteLength > 0) hash.update(chunk);
    },
    digestHex(): string {
      return bytesToHex(hash.digest());
    },
  };
};

export const makeInboundOpenAIResponsesBlobFileKey = (
  apiKeyHash: string,
  encoding: ExternalBlobEncoding,
): string => {
  const ext = encoding === 'base64-binary' ? 'bin' : 'txt';
  return `${OPENAI_RESPONSES_ITEM_BLOBS_FILE_ROOT}${apiKeyHash}/inbound/${randomFileSuffix()}.${ext}`;
};

type StoredOpenAIResponsesPayloadJson =
  | {
    version: 2;
    storage: 'inline';
    encoding: 'gzip';
    sha256: string;
    payload: string;
  }
  | {
    version: 2;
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
  // `null` when an already-written inbound blob was adopted zero-copy.
  readonly body: Uint8Array | null;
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
  readonly polyHashKey: PolyHashKey;
  readonly fileStore: FileStore;
  readonly tryAdoptStagedBlob: ((fileKey: string, blobIndex: number) => Promise<boolean>) | undefined;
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

const spillBase64Bytes = async (
  ctx: SpillContext,
  base64: string,
  bytes: Uint8Array,
): Promise<SerializedBlobChunk> => {
  const sha256 = await sha256Hex(bytes);
  const polyDigest = hashUtf8String(ctx.polyHashKey, base64);
  const fileKey = makeBlobFileKey(ctx, sha256, 'base64-binary');
  ctx.blobs.push({ blobIndex: ctx.blobs.length, fileKey, body: bytes });
  return {
    k: fileKey,
    e: 'base64-binary',
    rb: bytes.byteLength,
    tb: base64.length,
    jb: base64.length,
    s: sha256,
    ph: polyDigest.hash.toString(16),
  };
};

const spillUtf8Text = async (
  ctx: SpillContext,
  text: string,
  utf8Bytes: Uint8Array,
): Promise<SerializedBlobChunk> => {
  const sha256 = await sha256Hex(utf8Bytes);
  const hasher = createPolyHasher(ctx.polyHashKey);
  writeJsonStringContent(text, chunk => {
    hasher.updateUtf8String(chunk);
  });
  const polyDigest = hasher.digest();
  const fileKey = makeBlobFileKey(ctx, sha256, 'utf8');
  ctx.blobs.push({ blobIndex: ctx.blobs.length, fileKey, body: utf8Bytes });
  return {
    k: fileKey,
    e: 'utf8',
    rb: utf8Bytes.byteLength,
    tb: utf8Bytes.byteLength,
    jb: polyDigest.byteLength,
    s: sha256,
    ph: polyDigest.hash.toString(16),
  };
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
  const blob = await spillUtf8Text(ctx, value, utf8Bytes);
  return [blob];
};

const encodeLazyText = async (
  lazy: LazyText,
  ctx: SpillContext,
  allowSpill: boolean,
): Promise<unknown> => {
  if (!allowSpill) {
    return await materializeLazyText(lazy, ctx.fileStore);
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
    const blobIndex = ctx.blobs.length;
    if (ctx.tryAdoptStagedBlob !== undefined && await ctx.tryAdoptStagedBlob(existing.fileKey, blobIndex)) {
      ctx.blobs.push({ blobIndex, fileKey: existing.fileKey, body: null });
      appendSerializedChunk(encodedChunks, {
        k: existing.fileKey,
        e: existing.encoding,
        rb: existing.rawByteLength,
        tb: existing.textByteLength,
        jb: existing.jsonEscapedByteLength,
        s: existing.sha256,
        ph: existing.jsonEscapedPolyHash.hash.toString(16),
      });
      continue;
    }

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
    const newFileKey = makeBlobFileKey(ctx, existing.sha256, existing.encoding);
    ctx.blobs.push({ blobIndex, fileKey: newFileKey, body: bytes });
    appendSerializedChunk(encodedChunks, {
      k: newFileKey,
      e: existing.encoding,
      rb: existing.rawByteLength,
      tb: existing.textByteLength,
      jb: existing.jsonEscapedByteLength,
      s: existing.sha256,
      ph: existing.jsonEscapedPolyHash.hash.toString(16),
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
    const childAllowSpill = allowSpill && !OPENAI_RESPONSES_NON_SPILLED_KEYS.has(key);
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
  polyHashKey: PolyHashKey,
  fileStore: FileStore = getFileStore(),
  tryAdoptStagedBlob?: (fileKey: string, blobIndex: number) => Promise<boolean>,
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
    polyHashKey,
    fileStore,
    tryAdoptStagedBlob,
    blobs: [],
  };

  const encodedItem = await encodeItemValue(payload.item, ctx, true);
  const rawBytes = encoder.encode(JSON.stringify({ item: encodedItem }));
  const gzippedBytes = await gzipBytes(rawBytes);
  const skeletonSha256 = await sha256Hex(gzippedBytes);

  const inlineJson = JSON.stringify({
    version: 2,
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
    version: 2,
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
    ...prepared.blobs.flatMap(blob => (blob.body === null ? [] : [fileStore.put(blob.fileKey, blob.body)])),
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
    || !Number.isSafeInteger(rb)
    || rb < 0
    || typeof tb !== 'number'
    || !Number.isSafeInteger(tb)
    || tb < 0
    || typeof jb !== 'number'
    || !Number.isSafeInteger(jb)
    || jb < 0
    || typeof s !== 'string'
    || !SHA256_HEX_PATTERN.test(s)
    || typeof ph !== 'string'
    || !POLY_HASH_HEX_PATTERN.test(ph)
  ) {
    throw new Error(`Invalid lazy-text blob metadata in OpenAI Responses payload for id=${id}`);
  }
  if (e === 'base64-binary' && (tb !== Math.ceil(rb / 3) * 4 || jb !== tb)) {
    throw new Error(`Inconsistent base64-binary blob lengths in OpenAI Responses payload for id=${id}`);
  }
  if (e === 'utf8' && rb !== tb) {
    throw new Error(`Inconsistent utf8 blob lengths in OpenAI Responses payload for id=${id}`);
  }
  const hash = BigInt(`0x${ph}`);
  if (hash >= POLY130_PRIME || (jb === 0 && hash !== 0n)) {
    throw new Error(`Invalid lazy-text blob polyHash in OpenAI Responses payload for id=${id}`);
  }
  const jsonEscapedPolyHash: PolyHashDigest = { hash, byteLength: jb };
  return {
    fileKey: k,
    encoding: e,
    rawByteLength: rb,
    textByteLength: tb,
    jsonEscapedByteLength: jb,
    sha256: s,
    jsonEscapedPolyHash,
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
  // Legacy v1 rows (or any non-v2 format) are treated as absent/expired so v2
  // overwrites them cleanly without carrying v1 compatibility readers.
  if (parsed.version !== 2) return null;

  if (parsed.storage === 'inline') {
    if (
      parsed.encoding === 'gzip'
      && typeof parsed.payload === 'string'
      && typeof parsed.sha256 === 'string'
      && SHA256_HEX_PATTERN.test(parsed.sha256)
    ) {
      return {
        version: 2,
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
      version: 2,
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

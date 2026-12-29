import { decodeForgivingBase64, encodeBase64 } from './base-encoding.ts';

const LAZY_TEXT_BRAND: unique symbol = Symbol('floway.lazyText');

export type ExternalBlobEncoding = 'utf8' | 'base64-binary';

export interface ExternalBlobRef {
  readonly fileKey: string;
  readonly encoding: ExternalBlobEncoding;
  readonly rawByteLength: number;
  readonly textByteLength: number;
  // Precomputed JSON-escaped UTF-8 byte length used by streaming HTTP JSON
  // egress to emit exact `Content-Length` without reading external blobs.
  readonly jsonEscapedByteLength: number;
  readonly textHash?: string;
}

export type LazyTextChunk =
  | { readonly kind: 'inline'; readonly text: string }
  | { readonly kind: 'blob'; readonly blob: ExternalBlobRef };

export interface LazyText {
  readonly [LAZY_TEXT_BRAND]: true;
  readonly chunks: readonly LazyTextChunk[];
  readonly toString?: never;
  readonly valueOf?: never;
}

export type TextValue = string | LazyText;

export type UnspilledText<T> =
  0 extends (1 & T)
    ? T
    : T extends LazyText
      ? string
      : T extends string | number | boolean | bigint | symbol | undefined | null
        ? T
        : T extends Uint8Array | ((...args: never[]) => unknown)
          ? T
          : T extends object
            ? { [K in keyof T]: UnspilledText<T[K]> }
            : T;

export interface LazyTextBlobByteRange {
  readonly offset: number;
  readonly length: number;
}

export interface LazyTextBlobStore {
  get(key: string, range?: LazyTextBlobByteRange): Promise<Uint8Array | null>;
  getStream(key: string, range?: LazyTextBlobByteRange): Promise<ReadableStream<Uint8Array> | null>;
}

export class LazyTextBlobError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'LazyTextBlobError';
  }
}

export interface ExternalBlobTextHasher {
  updateUtf8(text: string): void;
  updateBytes(bytes: Uint8Array): void;
  digest(): string;
}

// Caps buffered or inline `data:` headers so unterminated or oversized `data:`
// prefixes cannot retain unbounded memory.
export const MAX_INLINE_DATA_URL_HEADER_CHARS = 256;

const URL_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]{0,63}:(?:\/\/)?/;

export interface InlineDataUrlMatch<TRest extends TextValue = TextValue> {
  readonly header: string;
  readonly mimeType: string;
  readonly rest: TRest;
}

const INLINE_BASE64_DATA_URL_PREFIX = /^data:([!#$%&'*+\-.^_`|~0-9A-Za-z]+\/[!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:;[^,;]*)*;base64,$/i;
// Preserve leading U+FEFF verbatim to invert TextEncoder.encode() faithfully.
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const jsonWithRawCheck = JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean };

const isOpaqueLeafObject = (value: object): boolean =>
  jsonWithRawCheck.isRawJSON?.(value) === true || ArrayBuffer.isView(value);

export const isLazyText = (value: unknown): value is LazyText =>
  typeof value === 'object'
  && value !== null
  && (value as Partial<LazyText>)[LAZY_TEXT_BRAND] === true;

export const isTextValue = (value: unknown): value is TextValue =>
  typeof value === 'string' || isLazyText(value);

// Shared null-prototype for every `LazyText` leaf so accidental native
// `JSON.stringify`, `Response.json`, or implicit string coercion fails loudly
// with zero overhead on non-lazy objects (V8 stays on its native fast path).
const LAZY_TEXT_PROTO = Object.freeze(Object.defineProperties(Object.create(null) as object, {
  toJSON: {
    value(): never {
      throw new TypeError('Cannot serialize LazyText with JSON.stringify; unspill or serialize via createLazyJsonBody');
    },
  },
  [Symbol.toPrimitive]: {
    value(): never {
      throw new TypeError('Cannot coerce LazyText to a primitive; unspill it first');
    },
  },
  [Symbol.toStringTag]: {
    value: 'LazyText',
  },
}));

export const createLazyText = (chunks: readonly LazyTextChunk[]): TextValue => {
  const normalized: LazyTextChunk[] = [];
  let hasBlob = false;

  for (const chunk of chunks) {
    if (chunk.kind === 'inline') {
      if (chunk.text.length === 0) continue;
      const previous = normalized.at(-1);
      if (previous?.kind === 'inline') {
        normalized[normalized.length - 1] = Object.freeze({
          kind: 'inline',
          text: previous.text + chunk.text,
        });
      } else {
        normalized.push(Object.freeze({ kind: 'inline', text: chunk.text }));
      }
      continue;
    }

    hasBlob = true;
    normalized.push(Object.freeze({
      kind: 'blob',
      blob: Object.freeze({ ...chunk.blob }),
    }));
  }

  if (!hasBlob) {
    const first = normalized[0];
    return first?.kind === 'inline' ? first.text : '';
  }

  const value = Object.create(LAZY_TEXT_PROTO) as {
    [LAZY_TEXT_BRAND]: true;
    chunks: readonly LazyTextChunk[];
    toString?: never;
    valueOf?: never;
  };
  value[LAZY_TEXT_BRAND] = true;
  value.chunks = Object.freeze(normalized);
  return Object.freeze(value);
};

export const concatTextValues = (...parts: readonly TextValue[]): TextValue => {
  if (parts.length === 0) return '';
  let hasLazy = false;
  for (const part of parts) {
    if (isLazyText(part)) {
      hasLazy = true;
      break;
    }
  }
  if (!hasLazy) return (parts as readonly string[]).join('');

  const chunks: LazyTextChunk[] = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      if (part.length > 0) chunks.push({ kind: 'inline', text: part });
    } else {
      for (const chunk of part.chunks) chunks.push(chunk);
    }
  }
  return createLazyText(chunks);
};

export const lazy = (
  strings: TemplateStringsArray,
  ...values: readonly TextValue[]
): TextValue => {
  let hasLazy = false;
  for (const value of values) {
    if (isLazyText(value)) {
      hasLazy = true;
      break;
    }
  }
  if (!hasLazy) {
    let out = strings[0]!;
    for (let index = 0; index < values.length; index++) {
      out += (values[index] as string) + strings[index + 1]!;
    }
    return out;
  }

  const chunks: LazyTextChunk[] = [];
  for (let index = 0; index < strings.length; index++) {
    const literal = strings[index]!;
    if (literal.length > 0) chunks.push({ kind: 'inline', text: literal });
    if (index < values.length) {
      const value = values[index]!;
      if (typeof value === 'string') {
        if (value.length > 0) chunks.push({ kind: 'inline', text: value });
      } else {
        for (const chunk of value.chunks) chunks.push(chunk);
      }
    }
  }
  return createLazyText(chunks);
};

export const isTextValueNonEmpty = (value: TextValue): boolean => {
  if (typeof value === 'string') return value.length > 0;
  return value.chunks.some(chunk =>
    chunk.kind === 'inline' ? chunk.text.length > 0 : chunk.blob.textByteLength > 0);
};

const CANONICAL_BASE64_INLINE_PATTERN = /^[A-Za-z0-9+/=]*$/;
// Final data chars before `=` (low 2 bits zero) and `==` (low 4 bits zero).
const VALID_SINGLE_PAD_PREV = /^[AEIMQUYcgkosw048]$/;
const VALID_DOUBLE_PAD_PREV = /^[AQgw]$/;

const trailingPaddingOfInlineText = (text: string): number | null => {
  const firstEq = text.indexOf('=');
  if (firstEq === -1) return 0;
  const padding = text.length - firstEq;
  if (padding > 2 || text.slice(firstEq) !== '='.repeat(padding)) return null;
  return padding;
};

// Computes the exact decoded byte length of a canonical Base64 TextValue
// without reading external blobs. Returns null when the value is not aligned to
// 4-char groups, contains interior padding, carries inconsistent base64-binary
// metadata, or ends with a utf8 blob whose trailing `=` count cannot be
// determined from metadata alone.
export const canonicalBase64DecodedByteLength = (value: TextValue): number | null => {
  if (typeof value === 'string') {
    if (value.length === 0) return 0;
    if (value.length % 4 !== 0) return null;
    const padding = trailingPaddingOfInlineText(value);
    if (padding === null) return null;
    return (value.length / 4) * 3 - padding;
  }

  const nonEmpty: LazyTextChunk[] = [];
  let totalChars = 0;
  for (const chunk of value.chunks) {
    if (chunk.kind === 'blob' && chunk.blob.encoding === 'base64-binary') {
      if (chunk.blob.textByteLength !== Math.ceil(chunk.blob.rawByteLength / 3) * 4) return null;
    }
    const len = chunk.kind === 'inline' ? chunk.text.length : chunk.blob.textByteLength;
    if (len === 0) continue;
    totalChars += len;
    if (!Number.isSafeInteger(totalChars)) return null;
    nonEmpty.push(chunk);
  }

  if (nonEmpty.length === 0) return 0;
  if (totalChars % 4 !== 0) return null;

  const lastIndex = nonEmpty.length - 1;
  const last = nonEmpty[lastIndex]!;
  for (let i = 0; i < lastIndex; i += 1) {
    const chunk = nonEmpty[i]!;
    if (chunk.kind === 'inline') {
      if (chunk.text.includes('=')) return null;
      continue;
    }
    if (chunk.blob.encoding === 'base64-binary' && chunk.blob.rawByteLength % 3 !== 0) {
      const canPairWithSingleTrailingEquals = i === lastIndex - 1
        && last.kind === 'inline'
        && last.text === '='
        && chunk.blob.rawByteLength % 3 === 2;
      if (!canPairWithSingleTrailingEquals) return null;
    }
  }

  let padding: number;
  if (last.kind === 'blob') {
    if (last.blob.encoding !== 'base64-binary') return null;
    const rem = last.blob.rawByteLength % 3;
    padding = rem === 0 ? 0 : 3 - rem;
  } else if (last.text.length >= 2) {
    const inlinePadding = trailingPaddingOfInlineText(last.text);
    if (inlinePadding === null) return null;
    padding = inlinePadding;
  } else if (last.text !== '=') {
    padding = 0;
  } else {
    const prev = nonEmpty[lastIndex - 1];
    if (prev?.kind !== 'blob' || prev.blob.encoding !== 'base64-binary') return null;
    const prevRem = prev.blob.rawByteLength % 3;
    if (prevRem === 1) return null;
    padding = prevRem === 2 ? 2 : 1;
  }

  return (totalChars / 4) * 3 - padding;
};

// Strict variant for untrusted LazyText values that must be verified as valid
// canonical Base64 without reading blobs: every blob chunk must be
// `base64-binary`, every inline chunk must contain only canonical Base64 chars,
// and trailing padding bits on the last non-empty inline chunk must be zero.
export const strictBinaryLazyBase64DecodedByteLength = (value: LazyText): number | null => {
  let lastNonEmpty: LazyTextChunk | undefined;
  for (const chunk of value.chunks) {
    if (chunk.kind === 'blob') {
      if (chunk.blob.encoding !== 'base64-binary') return null;
      if (chunk.blob.textByteLength > 0) lastNonEmpty = chunk;
    } else {
      if (!CANONICAL_BASE64_INLINE_PATTERN.test(chunk.text)) return null;
      if (chunk.text.length > 0) lastNonEmpty = chunk;
    }
  }

  const byteLength = canonicalBase64DecodedByteLength(value);
  if (byteLength === null) return null;

  if (lastNonEmpty?.kind === 'inline') {
    const firstEq = lastNonEmpty.text.indexOf('=');
    if (firstEq !== -1) {
      if (firstEq === 0) return null;
      const padLen = lastNonEmpty.text.length - firstEq;
      const prevChar = lastNonEmpty.text[firstEq - 1]!;
      const validPrev = padLen === 1
        ? VALID_SINGLE_PAD_PREV.test(prevChar)
        : VALID_DOUBLE_PAD_PREV.test(prevChar);
      if (!validPrev) return null;
    }
  }

  return byteLength;
};

export function matchInlineDataUrlPrefix(value: string): InlineDataUrlMatch<string> | null;
export function matchInlineDataUrlPrefix(value: LazyText): InlineDataUrlMatch<LazyText> | null;
export function matchInlineDataUrlPrefix(value: TextValue): InlineDataUrlMatch | null;
export function matchInlineDataUrlPrefix(value: TextValue): InlineDataUrlMatch | null {
  if (typeof value === 'string') {
    if (value.length < 5 || value.slice(0, 5).toLowerCase() !== 'data:') return null;
    const comma = value.indexOf(',');
    if (comma === -1) return null;
    const header = value.slice(0, comma + 1);
    const match = INLINE_BASE64_DATA_URL_PREFIX.exec(header);
    if (match === null) return null;
    return {
      header,
      mimeType: match[1]!,
      rest: value.slice(comma + 1),
    };
  }

  const first = value.chunks[0];
  if (first?.kind !== 'inline') return null;
  const comma = first.text.indexOf(',');
  if (comma === -1) return null;
  const header = first.text.slice(0, comma + 1);
  const match = INLINE_BASE64_DATA_URL_PREFIX.exec(header);
  if (match === null) return null;
  const tail = first.text.slice(comma + 1);
  const rest = createLazyText([
    ...(tail.length > 0 ? [{ kind: 'inline' as const, text: tail }] : []),
    ...value.chunks.slice(1),
  ]) as LazyText;
  return {
    header,
    mimeType: match[1]!,
    rest,
  };
}

export const extractInlineUrlPrefix = (value: string): string | null => {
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

export const containsLazyText = (value: unknown): boolean => {
  if (value === null || typeof value !== 'object') return false;
  if (isLazyText(value)) return true;
  if (isOpaqueLeafObject(value)) return false;
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (containsLazyText(entry)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (containsLazyText((value as Record<string, unknown>)[key])) return true;
  }
  return false;
};

const readBlobBytes = async (
  blob: ExternalBlobRef,
  blobStore: LazyTextBlobStore,
  range?: LazyTextBlobByteRange,
): Promise<Uint8Array> => {
  let bytes: Uint8Array | null;
  try {
    bytes = range === undefined
      ? await blobStore.get(blob.fileKey)
      : await blobStore.get(blob.fileKey, range);
  } catch (cause) {
    throw new LazyTextBlobError(`Failed to read external lazy-text blob: ${blob.fileKey}`, { cause });
  }
  if (bytes === null) {
    throw new LazyTextBlobError(`External lazy-text blob missing: ${blob.fileKey}`);
  }
  return range !== undefined && bytes.byteLength > range.length
    ? bytes.subarray(0, range.length)
    : bytes;
};

const readBlobString = async (
  blob: ExternalBlobRef,
  blobStore: LazyTextBlobStore,
): Promise<string> => {
  const bytes = await readBlobBytes(blob, blobStore);
  return blob.encoding === 'base64-binary'
    ? encodeBase64(bytes)
    : fatalUtf8Decoder.decode(bytes);
};

const readCachedBlobString = (
  blob: ExternalBlobRef,
  blobStore: LazyTextBlobStore | undefined,
  cache: Map<string, Promise<string>>,
): Promise<string> => {
  const cacheKey = `${blob.fileKey}\0${blob.encoding}`;
  let pending = cache.get(cacheKey);
  if (pending === undefined) {
    pending = readBlobString(blob, requireBlobStore(blobStore));
    cache.set(cacheKey, pending);
  }
  return pending;
};

const requireBlobStore = (blobStore: LazyTextBlobStore | undefined): LazyTextBlobStore => {
  if (blobStore === undefined) {
    throw new LazyTextBlobError('Cannot unspill LazyText without a fileStore');
  }
  return blobStore;
};

// Reads at most `maxDecodedBytes` decoded binary bytes from the head of a
// base64-valued `LazyText` using ranged blob reads so format sniffing avoids
// full-object transfers.
export const readLazyBase64Prefix = async (
  lazyBase64: LazyText,
  maxDecodedBytes: number,
  fileStore: LazyTextBlobStore | undefined,
): Promise<Uint8Array> => {
  if (maxDecodedBytes <= 0) return new Uint8Array(0);
  const store = requireBlobStore(fileStore);

  const first = lazyBase64.chunks[0];
  if (
    first?.kind === 'blob'
    && first.blob.encoding === 'base64-binary'
    && (lazyBase64.chunks.length === 1 || first.blob.rawByteLength >= maxDecodedBytes)
  ) {
    const length = Math.min(maxDecodedBytes, first.blob.rawByteLength);
    if (length === 0) return new Uint8Array(0);
    return await readBlobBytes(first.blob, store, { offset: 0, length });
  }

  const targetChars = Math.ceil(maxDecodedBytes / 3) * 4;
  let collected = '';
  for (const chunk of lazyBase64.chunks) {
    const remainingChars = targetChars - collected.length;
    if (remainingChars <= 0) break;
    if (chunk.kind === 'inline') {
      collected += chunk.text.slice(0, remainingChars);
      continue;
    }
    if (chunk.blob.encoding === 'base64-binary') {
      const length = Math.min(Math.ceil(remainingChars / 4) * 3, chunk.blob.rawByteLength);
      if (length === 0) continue;
      const prefixBytes = await readBlobBytes(chunk.blob, store, { offset: 0, length });
      collected += encodeBase64(prefixBytes).slice(0, remainingChars);
      continue;
    }
    const length = Math.min(remainingChars, chunk.blob.rawByteLength);
    if (length === 0) continue;
    const prefixBytes = await readBlobBytes(chunk.blob, store, { offset: 0, length });
    collected += fatalUtf8Decoder.decode(prefixBytes).slice(0, remainingChars);
  }
  const alignedLen = collected.length - (collected.length % 4);
  if (alignedLen === 0) return new Uint8Array(0);
  const decoded = decodeForgivingBase64(collected.slice(0, alignedLen));
  return decoded.subarray(0, Math.min(maxDecodedBytes, decoded.byteLength));
};

// Reads the raw binary payload of a base64-valued `LazyText`, bypassing base64
// encode/decode round-trips when the value is backed by a single binary blob.
export const readLazyBinaryBytes = async (
  lazyBase64: LazyText,
  fileStore: LazyTextBlobStore | undefined,
): Promise<Uint8Array> => {
  const only = lazyBase64.chunks.length === 1 ? lazyBase64.chunks[0] : undefined;
  if (only?.kind === 'blob' && only.blob.encoding === 'base64-binary') {
    return await readBlobBytes(only.blob, requireBlobStore(fileStore));
  }
  const base64 = await unspillLazyText(lazyBase64, fileStore);
  return decodeForgivingBase64(base64);
};

export const unspillLazyText = async (
  value: TextValue,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>> = new Map(),
): Promise<string> => {
  if (typeof value === 'string') return value;
  const resolved = await Promise.all(value.chunks.map(async chunk =>
    chunk.kind === 'inline'
      ? chunk.text
      : await readCachedBlobString(chunk.blob, fileStore, blobCache)));
  return resolved.join('');
};

const unspillAllWithCache = async (
  value: unknown,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<unknown> => {
  if (value === null || typeof value !== 'object') return value;
  if (isLazyText(value)) return await unspillLazyText(value, fileStore, blobCache);
  if (isOpaqueLeafObject(value)) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = await Promise.all(value.map(async entry => {
      if (entry === null || typeof entry !== 'object') return entry;
      const resolved = await unspillAllWithCache(entry, fileStore, blobCache);
      if (resolved !== entry) changed = true;
      return resolved;
    }));
    return changed ? next : value;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const changedEntries = new Map<string, unknown>();
  await Promise.all(keys.map(async key => {
    const entry = record[key];
    if (entry === null || typeof entry !== 'object') return;
    const resolved = await unspillAllWithCache(entry, fileStore, blobCache);
    if (resolved !== entry) changedEntries.set(key, resolved);
  }));
  if (changedEntries.size === 0) return value;

  const clone: Record<string, unknown> = { ...record };
  for (const [key, resolved] of changedEntries) {
    clone[key] = resolved;
  }
  return clone;
};

export const unspillAllLazyText = async <T>(
  value: T,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>> = new Map(),
): Promise<UnspilledText<T>> => {
  if (!containsLazyText(value)) return value as UnspilledText<T>;
  return await unspillAllWithCache(value, fileStore, blobCache) as UnspilledText<T>;
};

const unspillMatchingFieldsWithCache = async (
  value: unknown,
  fileStore: LazyTextBlobStore | undefined,
  match: (parent: Record<string, unknown>, key: string) => boolean,
  blobCache: Map<string, Promise<string>>,
): Promise<unknown> => {
  if (value === null || typeof value !== 'object' || isLazyText(value) || isOpaqueLeafObject(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = await Promise.all(value.map(async entry => {
      if (entry === null || typeof entry !== 'object' || isLazyText(entry) || isOpaqueLeafObject(entry)) {
        return entry;
      }
      const resolved = await unspillMatchingFieldsWithCache(entry, fileStore, match, blobCache);
      if (resolved !== entry) changed = true;
      return resolved;
    }));
    return changed ? next : value;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const changedEntries = new Map<string, unknown>();
  await Promise.all(keys.map(async key => {
    const entry = record[key];
    if (entry === null || typeof entry !== 'object' || isOpaqueLeafObject(entry)) return;
    const resolved = match(record, key)
      ? await unspillAllWithCache(entry, fileStore, blobCache)
      : await unspillMatchingFieldsWithCache(entry, fileStore, match, blobCache);
    if (resolved !== entry) changedEntries.set(key, resolved);
  }));
  if (changedEntries.size === 0) return value;

  const clone: Record<string, unknown> = { ...record };
  for (const [key, resolved] of changedEntries) {
    clone[key] = resolved;
  }
  return clone;
};

export const unspillLazyFields = async <T>(
  value: T,
  fileStore: LazyTextBlobStore | undefined,
  match: (parent: Record<string, unknown>, key: string) => boolean,
): Promise<T> => {
  if (!containsLazyText(value)) return value;
  return await unspillMatchingFieldsWithCache(value, fileStore, match, new Map()) as T;
};

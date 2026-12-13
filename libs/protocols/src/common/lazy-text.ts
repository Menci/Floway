import { encodeBase64, encodeHex } from './base-encoding.ts';
import type { PolyHashDigest } from '@floway-dev/poly-hash';

const LAZY_TEXT_BRAND: unique symbol = Symbol('floway.lazyText');

export type ExternalBlobEncoding = 'utf8' | 'base64-binary';

export interface ExternalBlobRef {
  readonly fileKey: string;
  readonly encoding: ExternalBlobEncoding;
  readonly rawByteLength: number;
  readonly textByteLength: number;
  readonly jsonEscapedByteLength: number;
  readonly sha256: string;
  readonly jsonEscapedPolyHash: PolyHashDigest;
}

export type LazyTextChunk =
  | { readonly kind: 'inline'; readonly text: string }
  | { readonly kind: 'blob'; readonly blob: ExternalBlobRef };

export interface LazyText {
  readonly [LAZY_TEXT_BRAND]: true;
  readonly chunks: readonly LazyTextChunk[];
}

export type TextValue = string | LazyText;

export type LoadedText<T> =
  0 extends (1 & T)
    ? T
    : T extends LazyText
      ? string
      : T extends string | number | boolean | bigint | symbol | undefined | null
        ? T
        : T extends Uint8Array | ((...args: never[]) => unknown)
          ? T
          : T extends readonly (infer U)[]
            ? T extends (infer M)[]
              ? LoadedText<M>[]
              : readonly LoadedText<U>[]
            : T extends object
              ? { [K in keyof T]: LoadedText<T[K]> }
              : T;

export interface LazyTextBlobStore {
  get(key: string): Promise<Uint8Array | null>;
  getStream(key: string): Promise<ReadableStream<Uint8Array> | null>;
}

export interface InlineDataUrlMatch<TRest extends TextValue = TextValue> {
  readonly header: string;
  readonly mimeType: string;
  readonly rest: TRest;
}

const JSON_STRING_ESCAPE_CHUNK_CHARS = 32 * 1024;
// Strings without quotes, backslashes, ASCII control chars, or UTF-16 surrogates
// need no JSON escaping and can be framed directly without copying multi-MB values.
const NEEDS_JSON_ESCAPE_PATTERN = /[\\"\u0000-\u001f\ud800-\udfff]/;
const INLINE_BASE64_DATA_URL_PREFIX = /^data:([!#$%&'*+\-.^_`|~0-9A-Za-z]+\/[!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:;[^,;]*)*;base64,$/i;
// Preserve leading U+FEFF verbatim to invert TextEncoder.encode() and match jsonEscapedByteLength.
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const jsonWithRawCheck = JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean };

const isRawJson = (value: unknown): boolean => jsonWithRawCheck.isRawJSON?.(value) === true;

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const view = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest('SHA-256', view);
  return encodeHex(new Uint8Array(digest));
};

export const isLazyText = (value: unknown): value is LazyText =>
  typeof value === 'object'
  && value !== null
  && (value as Partial<LazyText>)[LAZY_TEXT_BRAND] === true;

export const isTextValue = (value: unknown): value is TextValue =>
  typeof value === 'string' || isLazyText(value);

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

    if (chunk.blob.jsonEscapedPolyHash.byteLength !== chunk.blob.jsonEscapedByteLength) {
      throw new RangeError(
        `ExternalBlobRef jsonEscapedPolyHash.byteLength (${chunk.blob.jsonEscapedPolyHash.byteLength}) must equal jsonEscapedByteLength (${chunk.blob.jsonEscapedByteLength})`,
      );
    }
    hasBlob = true;
    normalized.push(Object.freeze({
      kind: 'blob',
      blob: Object.freeze({
        ...chunk.blob,
        jsonEscapedPolyHash: Object.freeze({ ...chunk.blob.jsonEscapedPolyHash }),
      }),
    }));
  }

  if (!hasBlob) {
    const first = normalized[0];
    return first?.kind === 'inline' ? first.text : '';
  }

  return Object.freeze({
    [LAZY_TEXT_BRAND]: true as const,
    chunks: Object.freeze(normalized),
  });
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
    let out = strings[0] ?? '';
    for (let index = 0; index < values.length; index++) {
      out += (values[index] as string) + (strings[index + 1] ?? '');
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

// Streams JSON-escaped string content (excluding surrounding quotes) in fixed
// slices while keeping UTF-16 surrogate pairs intact across slice boundaries.
export const writeJsonStringContent = (
  value: string,
  write: (chunk: string) => void,
): void => {
  if (value.length === 0) return;
  if (!NEEDS_JSON_ESCAPE_PATTERN.test(value)) {
    write(value);
    return;
  }
  if (value.length < JSON_STRING_ESCAPE_CHUNK_CHARS) {
    write(JSON.stringify(value).slice(1, -1));
    return;
  }
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(value.length, offset + JSON_STRING_ESCAPE_CHUNK_CHARS);
    if (end < value.length) {
      const lastCode = value.charCodeAt(end - 1);
      const nextCode = value.charCodeAt(end);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        end += 1;
      }
    }
    const escaped = JSON.stringify(value.slice(offset, end));
    write(escaped.slice(1, -1));
    offset = end;
  }
};

export const containsLazyText = (value: unknown): boolean => {
  if (value === null || typeof value !== 'object') return false;
  if (isLazyText(value)) return true;
  if (isRawJson(value)) return false;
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

const readVerifiedBlobString = async (
  blob: ExternalBlobRef,
  blobStore: LazyTextBlobStore,
): Promise<string> => {
  const bytes = await blobStore.get(blob.fileKey);
  if (bytes === null) {
    throw new Error(`External lazy-text blob missing: ${blob.fileKey}`);
  }
  if (bytes.byteLength !== blob.rawByteLength) {
    throw new Error(
      `External lazy-text blob size mismatch for ${blob.fileKey}: expected ${blob.rawByteLength}, got ${bytes.byteLength}`,
    );
  }
  const actualSha256 = await sha256Hex(bytes);
  if (actualSha256 !== blob.sha256) {
    throw new Error(`External lazy-text blob hash mismatch for ${blob.fileKey}`);
  }
  if (blob.encoding === 'base64-binary') {
    const encoded = encodeBase64(bytes);
    if (encoded.length !== blob.textByteLength) {
      throw new Error(
        `External lazy-text base64 length mismatch for ${blob.fileKey}: expected ${blob.textByteLength}, got ${encoded.length}`,
      );
    }
    return encoded;
  }
  return fatalUtf8Decoder.decode(bytes);
};

const readCachedBlobString = (
  blob: ExternalBlobRef,
  blobStore: LazyTextBlobStore,
  cache: Map<string, Promise<string>>,
): Promise<string> => {
  const cacheKey = `${blob.fileKey}\0${blob.encoding}\0${blob.rawByteLength}\0${blob.textByteLength}\0${blob.sha256}`;
  let pending = cache.get(cacheKey);
  if (pending === undefined) {
    pending = readVerifiedBlobString(blob, blobStore);
    cache.set(cacheKey, pending);
  }
  return pending;
};

const requireBlobStore = (blobStore: LazyTextBlobStore | undefined): LazyTextBlobStore => {
  if (blobStore === undefined) {
    throw new Error('Cannot load LazyText without a fileStore');
  }
  return blobStore;
};

export const loadLazyText = async (
  value: TextValue,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>> = new Map(),
): Promise<string> => {
  if (typeof value === 'string') return value;
  const store = requireBlobStore(fileStore);
  const resolved = await Promise.all(value.chunks.map(async chunk =>
    chunk.kind === 'inline'
      ? chunk.text
      : await readCachedBlobString(chunk.blob, store, blobCache)));
  return resolved.join('');
};

const loadAllWithCache = async (
  value: unknown,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<unknown> => {
  if (value === null || typeof value !== 'object') return value;
  if (isLazyText(value)) return await loadLazyText(value, fileStore, blobCache);
  if (isRawJson(value)) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = await Promise.all(value.map(async entry => {
      if (entry === null || typeof entry !== 'object') return entry;
      const resolved = await loadAllWithCache(entry, fileStore, blobCache);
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
    const resolved = await loadAllWithCache(entry, fileStore, blobCache);
    if (resolved !== entry) changedEntries.set(key, resolved);
  }));
  if (changedEntries.size === 0) return value;

  const clone: Record<string, unknown> = { ...record };
  for (const [key, resolved] of changedEntries) {
    clone[key] = resolved;
  }
  return clone;
};

export const loadAllLazyText = async <T>(
  value: T,
  fileStore: LazyTextBlobStore | undefined,
): Promise<LoadedText<T>> => {
  if (!containsLazyText(value)) return value as LoadedText<T>;
  return await loadAllWithCache(value, requireBlobStore(fileStore), new Map()) as LoadedText<T>;
};

const loadMatchingFieldsWithCache = async (
  value: unknown,
  fileStore: LazyTextBlobStore | undefined,
  match: (parent: Record<string, unknown>, key: string) => boolean,
  blobCache: Map<string, Promise<string>>,
): Promise<unknown> => {
  if (value === null || typeof value !== 'object' || isLazyText(value) || isRawJson(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = await Promise.all(value.map(async entry => {
      if (entry === null || typeof entry !== 'object' || isLazyText(entry) || isRawJson(entry)) {
        return entry;
      }
      const resolved = await loadMatchingFieldsWithCache(entry, fileStore, match, blobCache);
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
    if (entry === null || typeof entry !== 'object' || isRawJson(entry)) return;
    const resolved = match(record, key)
      ? await loadAllWithCache(entry, fileStore, blobCache)
      : await loadMatchingFieldsWithCache(entry, fileStore, match, blobCache);
    if (resolved !== entry) changedEntries.set(key, resolved);
  }));
  if (changedEntries.size === 0) return value;

  const clone: Record<string, unknown> = { ...record };
  for (const [key, resolved] of changedEntries) {
    clone[key] = resolved;
  }
  return clone;
};

export const loadLazyFields = async <T>(
  value: T,
  fileStore: LazyTextBlobStore | undefined,
  match: (parent: Record<string, unknown>, key: string) => boolean,
): Promise<T> => {
  if (!containsLazyText(value)) return value;
  return await loadMatchingFieldsWithCache(value, fileStore, match, new Map()) as T;
};

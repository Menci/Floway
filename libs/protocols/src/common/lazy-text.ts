import { encodeBase64, encodeHex } from './base-encoding.ts';
import type { PolyHashDigest } from '@floway-dev/poly-hash';

export const LAZY_TEXT_BRAND: unique symbol = Symbol('floway.lazyText');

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

export interface LazyTextBlobStore {
  get(key: string): Promise<Uint8Array | null>;
}

export interface InlineDataUrlMatch {
  readonly header: string;
  readonly mimeType: string;
  readonly rest: TextValue;
}

const JSON_STRING_ESCAPE_CHUNK_CHARS = 32 * 1024;
// Strings without quotes, backslashes, ASCII control chars, or UTF-16 surrogates
// need no JSON escaping and can be framed directly without copying multi-MB values.
const NEEDS_JSON_ESCAPE_PATTERN = /[\\"\u0000-\u001f\ud800-\udfff]/;
const INLINE_BASE64_DATA_URL_PREFIX = /^data:([!#$%&'*+\-.^_`|~0-9A-Za-z]+\/[!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:;[^,;]*)*;base64,$/i;
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const jsonWithRawCheck = JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean };

const isRawJson = (value: unknown): boolean => jsonWithRawCheck.isRawJSON?.(value) === true;

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const view = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest('SHA-256', view);
  return encodeHex(new Uint8Array(digest));
};

const utf8ByteLength = (text: string): number => {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 < text.length) {
        const next = text.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          index += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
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

export const isTextValueNonEmpty = (value: TextValue): boolean => {
  if (typeof value === 'string') return value.length > 0;
  return value.chunks.some(chunk =>
    chunk.kind === 'inline' ? chunk.text.length > 0 : chunk.blob.textByteLength > 0);
};

export const textValueByteLength = (value: TextValue): number => {
  if (typeof value === 'string') return utf8ByteLength(value);
  let total = 0;
  for (const chunk of value.chunks) {
    total += chunk.kind === 'inline' ? utf8ByteLength(chunk.text) : chunk.blob.textByteLength;
  }
  return total;
};

export const textValueStartsWith = (value: TextValue, prefix: string): boolean => {
  if (prefix.length === 0) return true;
  if (typeof value === 'string') return value.startsWith(prefix);
  const first = value.chunks[0];
  return first?.kind === 'inline' && first.text.startsWith(prefix);
};

export const matchInlineDataUrlPrefix = (value: TextValue): InlineDataUrlMatch | null => {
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
  ]);
  return {
    header,
    mimeType: match[1]!,
    rest,
  };
};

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

export const materializeLazyText = async (
  value: LazyText,
  blobStore: LazyTextBlobStore,
  blobCache: Map<string, Promise<string>> = new Map(),
): Promise<string> => {
  const resolved = await Promise.all(value.chunks.map(async chunk =>
    chunk.kind === 'inline'
      ? chunk.text
      : await readCachedBlobString(chunk.blob, blobStore, blobCache)));
  return resolved.join('');
};

const materializeValueWithCache = async (
  value: unknown,
  blobStore: LazyTextBlobStore,
  blobCache: Map<string, Promise<string>>,
): Promise<unknown> => {
  if (value === null || typeof value !== 'object') return value;
  if (isLazyText(value)) return await materializeLazyText(value, blobStore, blobCache);
  if (isRawJson(value)) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = await Promise.all(value.map(async entry => {
      if (entry === null || typeof entry !== 'object') return entry;
      const resolved = await materializeValueWithCache(entry, blobStore, blobCache);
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
    const resolved = await materializeValueWithCache(entry, blobStore, blobCache);
    if (resolved !== entry) changedEntries.set(key, resolved);
  }));
  if (changedEntries.size === 0) return value;

  const clone: Record<string, unknown> = { ...record };
  for (const [key, resolved] of changedEntries) {
    clone[key] = resolved;
  }
  return clone;
};

export const materializeLazyTextInValue = async <T>(
  value: T,
  blobStore: LazyTextBlobStore,
): Promise<T> => {
  if (!containsLazyText(value)) return value;
  return await materializeValueWithCache(value, blobStore, new Map()) as T;
};

import { isRawNumber } from './json.ts';
import {
  isLazyText,
  type ExternalBlobRef,
  type TextValue,
} from './lazy-text.ts';

const TAG_NULL = 0x00;
const TAG_FALSE = 0x01;
const TAG_TRUE = 0x02;
const TAG_NUMBER = 0x03;
const TAG_STRING = 0x04;
const TAG_ARRAY_START = 0x05;
const TAG_OBJECT_START = 0x06;
const TAG_END = 0x07;

const TAG_NULL_BYTES = new Uint8Array([TAG_NULL]);
const TAG_FALSE_BYTES = new Uint8Array([TAG_FALSE]);
const TAG_TRUE_BYTES = new Uint8Array([TAG_TRUE]);
const TAG_ARRAY_START_BYTES = new Uint8Array([TAG_ARRAY_START]);
const TAG_OBJECT_START_BYTES = new Uint8Array([TAG_OBJECT_START]);
const TAG_END_BYTES = new Uint8Array([TAG_END]);

const TWO32 = 0x1_0000_0000;

export interface CanonicalByteSink {
  writeBytes(bytes: Uint8Array): void;
  writeUtf8(text: string): void;
  writeBlob(blob: ExternalBlobRef): void;
}

declare const INCREMENTAL_HASH_CHECKPOINT: unique symbol;

// Opaque checkpoint emitted by an `IncrementalByteHasher` so protocol and
// upstream code can buffer precomputed field/part digests and resume prefix
// hashing without depending on any specific hash primitive.
export interface IncrementalHashCheckpoint {
  readonly [INCREMENTAL_HASH_CHECKPOINT]: unknown;
}

export interface IncrementalHashStream extends CanonicalByteSink {
  writeCheckpoint(checkpoint: IncrementalHashCheckpoint): void;
  checkpoint(): IncrementalHashCheckpoint;
  finalize(): string;
}

export interface IncrementalByteHasher {
  create(initial?: IncrementalHashCheckpoint): IncrementalHashStream;
  finalize(checkpoint: IncrementalHashCheckpoint): string;
}

const wtf8ByteLength = (text: string): number => {
  let total = 0;
  const len = text.length;
  for (let pos = 0; pos < len;) {
    const c = text.charCodeAt(pos++);
    if (c < 0x80) {
      total += 1;
    } else if (c < 0x800) {
      total += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (pos < len) {
        const c2 = text.charCodeAt(pos);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          pos += 1;
          total += 4;
          continue;
        }
      }
      total += 3;
    } else {
      total += 3;
    }
  }
  return total;
};

// WTF-8 preserves lone UTF-16 surrogates losslessly so ill-formed JS strings
// stay injective and disjoint from U+FFFD.
const encodeWtf8 = (text: string, byteLength: number): Uint8Array => {
  const out = new Uint8Array(byteLength);
  let offset = 0;
  const len = text.length;
  for (let pos = 0; pos < len;) {
    const c = text.charCodeAt(pos++);
    if (c < 0x80) {
      out[offset++] = c;
    } else if (c < 0x800) {
      out[offset++] = 0xc0 | (c >> 6);
      out[offset++] = 0x80 | (c & 0x3f);
    } else if (c >= 0xd800 && c <= 0xdbff && pos < len) {
      const c2 = text.charCodeAt(pos);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        pos += 1;
        const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        out[offset++] = 0xf0 | (cp >> 18);
        out[offset++] = 0x80 | ((cp >> 12) & 0x3f);
        out[offset++] = 0x80 | ((cp >> 6) & 0x3f);
        out[offset++] = 0x80 | (cp & 0x3f);
        continue;
      }
      out[offset++] = 0xe0 | (c >> 12);
      out[offset++] = 0x80 | ((c >> 6) & 0x3f);
      out[offset++] = 0x80 | (c & 0x3f);
    } else {
      out[offset++] = 0xe0 | (c >> 12);
      out[offset++] = 0x80 | ((c >> 6) & 0x3f);
      out[offset++] = 0x80 | (c & 0x3f);
    }
  }
  return out;
};

const writeInlineStringBytes = (text: string, byteLength: number, sink: CanonicalByteSink): void => {
  if (text.length === 0) return;
  if (text.isWellFormed()) {
    sink.writeUtf8(text);
    return;
  }
  sink.writeBytes(encodeWtf8(text, byteLength));
};

const writeTaggedLength = (tag: number, byteLength: number, sink: CanonicalByteSink): void => {
  const header = new Uint8Array(9);
  header[0] = tag;
  const hi = Math.floor(byteLength / TWO32);
  const lo = byteLength >>> 0;
  header[1] = (hi >>> 24) & 0xff;
  header[2] = (hi >>> 16) & 0xff;
  header[3] = (hi >>> 8) & 0xff;
  header[4] = hi & 0xff;
  header[5] = (lo >>> 24) & 0xff;
  header[6] = (lo >>> 16) & 0xff;
  header[7] = (lo >>> 8) & 0xff;
  header[8] = lo & 0xff;
  sink.writeBytes(header);
};

export const isJsonOmittedValue = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol';

export const writeCanonicalArrayStart = (sink: CanonicalByteSink): void => {
  sink.writeBytes(TAG_ARRAY_START_BYTES);
};

export const writeCanonicalObjectStart = (sink: CanonicalByteSink): void => {
  sink.writeBytes(TAG_OBJECT_START_BYTES);
};

export const writeCanonicalContainerEnd = (sink: CanonicalByteSink): void => {
  sink.writeBytes(TAG_END_BYTES);
};

// Length-prefixed raw UTF-8/WTF-8 framing keeps all JS strings prefix-free and
// injective while letting external well-formed UTF-8 `LazyText` blobs splice
// their precomputed raw digests in O(1).
export const writeCanonicalString = (value: TextValue, sink: CanonicalByteSink): void => {
  if (typeof value === 'string') {
    const byteLength = wtf8ByteLength(value);
    writeTaggedLength(TAG_STRING, byteLength, sink);
    writeInlineStringBytes(value, byteLength, sink);
    return;
  }

  let totalBytes = 0;
  const chunkLengths: number[] = [];
  for (const chunk of value.chunks) {
    const chunkBytes = chunk.kind === 'inline'
      ? wtf8ByteLength(chunk.text)
      : chunk.blob.textByteLength;
    if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 0) {
      throw new RangeError(`Invalid textByteLength in LazyText chunk: ${chunkBytes}`);
    }
    if (chunkBytes > Number.MAX_SAFE_INTEGER - totalBytes) {
      throw new RangeError('Canonical string byte length exceeds Number.MAX_SAFE_INTEGER');
    }
    chunkLengths.push(chunkBytes);
    totalBytes += chunkBytes;
  }

  writeTaggedLength(TAG_STRING, totalBytes, sink);
  for (let index = 0; index < value.chunks.length; index++) {
    const chunk = value.chunks[index]!;
    if (chunk.kind === 'inline') {
      writeInlineStringBytes(chunk.text, chunkLengths[index]!, sink);
    } else {
      sink.writeBlob(chunk.blob);
    }
  }
};

export const writeCanonicalObject = (
  obj: Readonly<Record<string, unknown>>,
  sink: CanonicalByteSink,
  keepKey?: (key: string, value: unknown) => boolean,
  writeValue?: (key: string, value: unknown, sink: CanonicalByteSink) => void,
): void => {
  const keys = Object.keys(obj);
  if (keys.length > 1) keys.sort();
  sink.writeBytes(TAG_OBJECT_START_BYTES);
  for (const key of keys) {
    const entry = obj[key];
    if (isJsonOmittedValue(entry)) continue;
    if (keepKey !== undefined && !keepKey(key, entry)) continue;
    writeCanonicalString(key, sink);
    if (writeValue !== undefined) {
      writeValue(key, entry, sink);
    } else {
      writeCanonicalValue(entry, sink);
    }
  }
  sink.writeBytes(TAG_END_BYTES);
};

// Emits a deterministic, prefix-free (self-delimiting) tagged encoding
// (injective over canonical JSON-model values) so consecutive values can be
// concatenated in one sink without delimiters.
export const writeCanonicalValue = (value: unknown, sink: CanonicalByteSink): void => {
  if (typeof value === 'string' || isLazyText(value)) {
    writeCanonicalString(value, sink);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      sink.writeBytes(TAG_NULL_BYTES);
      return;
    }
    const text = String(value);
    writeTaggedLength(TAG_NUMBER, text.length, sink);
    sink.writeUtf8(text);
    return;
  }
  if (isRawNumber(value)) {
    const text = (value as { readonly rawJSON: string }).rawJSON;
    const byteLength = wtf8ByteLength(text);
    writeTaggedLength(TAG_NUMBER, byteLength, sink);
    writeInlineStringBytes(text, byteLength, sink);
    return;
  }
  if (typeof value === 'boolean') {
    sink.writeBytes(value ? TAG_TRUE_BYTES : TAG_FALSE_BYTES);
    return;
  }
  if (value === null || typeof value !== 'object') {
    sink.writeBytes(TAG_NULL_BYTES);
    return;
  }
  if (Array.isArray(value)) {
    sink.writeBytes(TAG_ARRAY_START_BYTES);
    for (const entry of value) {
      if (isJsonOmittedValue(entry)) {
        sink.writeBytes(TAG_NULL_BYTES);
      } else {
        writeCanonicalValue(entry, sink);
      }
    }
    sink.writeBytes(TAG_END_BYTES);
    return;
  }
  writeCanonicalObject(value as Readonly<Record<string, unknown>>, sink);
};

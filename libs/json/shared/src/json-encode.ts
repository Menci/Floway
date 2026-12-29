import { isRawJson } from './json.ts';
import { isLazyText } from './lazy-text.ts';

const textEncoder = new TextEncoder();

// Strings without quotes, backslashes, ASCII control chars, or UTF-16 surrogates
// need no JSON escaping and can be framed directly without copying multi-MB values.
const NEEDS_JSON_ESCAPE_PATTERN = /[\\"\u0000-\u001f\ud800-\udfff]/;
const LITERAL_FLUSH_CHARS = 16 * 1024;
const JSON_STRING_SLICE_CHARS = 32 * 1024;

export const sliceEndOutsideSurrogatePair = (
  text: string,
  offset: number,
  maxChars: number,
): number => {
  let end = Math.min(text.length, offset + maxChars);
  if (end < text.length) {
    const lastCode = text.charCodeAt(end - 1);
    const nextCode = text.charCodeAt(end);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end += 1;
    }
  }
  return end;
};

// Computes the exact UTF-8 byte length of ECMA-262 QuoteJSONString content
// (excluding surrounding quotes) in one allocation-free pass.
export const jsonEscapedStringUtf8ByteLength = (text: string): number => {
  let bytes = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20) {
      bytes += (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) ? 2 : 6;
    } else if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      // Lone high surrogates serialize as `\ud8xx` (6 ASCII bytes).
      bytes += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Lone low surrogates serialize as `\udcxx` (6 ASCII bytes).
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

// Valid UTF-8 contains no lone surrogates and no bytes < 0x80 inside multi-byte
// sequences, so per ECMA-262 QuoteJSONString only `"`, `\`, and `< 0x20` expand.
export const jsonEscapedUtf8ByteLength = (utf8Bytes: Uint8Array): number => {
  let extra = 0;
  for (let i = 0; i < utf8Bytes.byteLength; i += 1) {
    const b = utf8Bytes[i]!;
    if (b < 0x20) {
      extra += (b === 0x08 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d) ? 1 : 5;
    } else if (b === 0x22 || b === 0x5c) {
      extra += 1;
    }
  }
  return utf8Bytes.byteLength + extra;
};

const encodeEscapedSlice = (slice: string): Uint8Array => {
  const escaped = NEEDS_JSON_ESCAPE_PATTERN.test(slice)
    ? JSON.stringify(slice).slice(1, -1)
    : slice;
  return textEncoder.encode(escaped);
};

// Streams JSON-escaped UTF-8 bytes of string content (excluding surrounding
// quotes) in bounded slices while keeping UTF-16 surrogate pairs intact.
export const emitJsonStringContentBytes = (
  value: string,
  onBytes: (bytes: Uint8Array) => void,
): void => {
  if (value.length === 0) return;
  if (value.length <= JSON_STRING_SLICE_CHARS) {
    const encoded = encodeEscapedSlice(value);
    if (encoded.byteLength > 0) onBytes(encoded);
    return;
  }
  for (let offset = 0; offset < value.length;) {
    const end = sliceEndOutsideSurrogatePair(value, offset, JSON_STRING_SLICE_CHARS);
    const encoded = encodeEscapedSlice(value.slice(offset, end));
    if (encoded.byteLength > 0) onBytes(encoded);
    offset = end;
  }
};

const hasPrimitiveSlot = (accessor: (this: unknown) => unknown, value: object): boolean => {
  try {
    accessor.call(value);
    return true;
  } catch {
    return false;
  }
};

// Unboxes primitive wrapper objects per ECMA-262 SerializeJSONProperty step 4
// (`[[NumberData]]` -> ToNumber, `[[StringData]]` -> ToString,
// `[[BooleanData]]` and `[[BigIntData]]` -> direct slot read) across realms
// and subclasses while keeping plain objects and arrays off the try/catch path.
const unboxJsonPrimitive = (value: object): unknown => {
  if (Array.isArray(value)) return value;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    return value;
  }
  if (hasPrimitiveSlot(Number.prototype.valueOf, value)) return Number(value);
  if (hasPrimitiveSlot(String.prototype.valueOf, value)) return String(value);
  try {
    return Boolean.prototype.valueOf.call(value);
  } catch {
    // Not a Boolean wrapper object.
  }
  try {
    return BigInt.prototype.valueOf.call(value);
  } catch {
    // Not a BigInt wrapper object.
  }
  return value;
};

export const replaceJsonValue = (raw: unknown, key: string): unknown => {
  let value = raw;
  if (
    ((typeof value === 'object' && value !== null) || typeof value === 'bigint')
    && !isLazyText(value)
    && !isRawJson(value)
  ) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      value = (toJSON as (this: unknown, propertyKey: string) => unknown).call(value, key);
    }
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (typeof value === 'object' && value !== null && !isLazyText(value) && !isRawJson(value)) {
    return unboxJsonPrimitive(value);
  }
  return value;
};

type TraversalFrame =
  | {
    readonly kind: 'array';
    readonly container: readonly unknown[];
    index: number;
  }
  | {
    readonly kind: 'object';
    readonly container: Record<string, unknown>;
    readonly keys: readonly string[];
    index: number;
    first: boolean;
  };

// Yields bounded UTF-8 JSON byte chunks for any JSON-serializable value,
// slicing large strings so neither JSON escaping nor UTF-8 encoding ever
// materializes an unbounded multi-MB string or buffer.
export function* jsonByteChunks(rootValue: unknown): Generator<Uint8Array> {
  const activeStack = new Set<object>();
  const frames: TraversalFrame[] = [];
  let buffer = '';

  const flush = function* (): Generator<Uint8Array> {
    if (buffer.length === 0) return;
    const encoded = textEncoder.encode(buffer);
    buffer = '';
    if (encoded.byteLength > 0) yield encoded;
  };

  const emitString = function* (value: string): Generator<Uint8Array> {
    buffer += '"';
    if (value.length >= JSON_STRING_SLICE_CHARS) {
      yield* flush();
      for (let offset = 0; offset < value.length;) {
        const end = sliceEndOutsideSurrogatePair(value, offset, JSON_STRING_SLICE_CHARS);
        const encoded = encodeEscapedSlice(value.slice(offset, end));
        if (encoded.byteLength > 0) yield encoded;
        offset = end;
      }
      buffer += '"';
      return;
    }
    if (value.length > 0) {
      buffer += NEEDS_JSON_ESCAPE_PATTERN.test(value)
        ? JSON.stringify(value).slice(1, -1)
        : value;
    }
    buffer += '"';
    if (buffer.length >= LITERAL_FLUSH_CHARS) {
      yield* flush();
    }
  };

  const emitValue = function* (value: unknown): Generator<Uint8Array> {
    if (isRawJson(value)) {
      buffer += value.rawJSON;
      if (buffer.length >= LITERAL_FLUSH_CHARS) yield* flush();
      return;
    }
    switch (typeof value) {
    case 'string':
      yield* emitString(value);
      return;
    case 'number':
      buffer += Number.isFinite(value) ? String(value) : 'null';
      if (buffer.length >= LITERAL_FLUSH_CHARS) yield* flush();
      return;
    case 'boolean':
      buffer += value ? 'true' : 'false';
      if (buffer.length >= LITERAL_FLUSH_CHARS) yield* flush();
      return;
    case 'undefined':
      buffer += 'null';
      if (buffer.length >= LITERAL_FLUSH_CHARS) yield* flush();
      return;
    case 'object':
      if (value === null) {
        buffer += 'null';
        if (buffer.length >= LITERAL_FLUSH_CHARS) yield* flush();
        return;
      }
      break;
    default:
      throw new TypeError(`Do not know how to serialize a ${typeof value === 'bigint' ? 'BigInt' : typeof value}`);
    }

    if (activeStack.has(value)) {
      throw new TypeError('Converting circular structure to JSON');
    }
    activeStack.add(value);
    if (Array.isArray(value)) {
      buffer += '[';
      frames.push({ kind: 'array', container: value, index: 0 });
    } else {
      const record = value as Record<string, unknown>;
      buffer += '{';
      frames.push({ kind: 'object', container: record, keys: Object.keys(record), index: 0, first: true });
    }
    if (buffer.length >= LITERAL_FLUSH_CHARS) yield* flush();
  };

  yield* emitValue(replaceJsonValue(rootValue, ''));

  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    if (frame.kind === 'array') {
      if (frame.index >= frame.container.length) {
        buffer += ']';
        activeStack.delete(frame.container);
        frames.pop();
        if (buffer.length >= LITERAL_FLUSH_CHARS) yield* flush();
        continue;
      }
      const idx = frame.index;
      frame.index += 1;
      if (idx > 0) buffer += ',';
      yield* emitValue(replaceJsonValue(frame.container[idx], String(idx)));
      continue;
    }

    if (frame.index >= frame.keys.length) {
      buffer += '}';
      activeStack.delete(frame.container);
      frames.pop();
      if (buffer.length >= LITERAL_FLUSH_CHARS) yield* flush();
      continue;
    }
    const key = frame.keys[frame.index]!;
    frame.index += 1;
    const entry = replaceJsonValue(frame.container[key], key);
    if (entry === undefined) continue;
    if (!frame.first) buffer += ',';
    frame.first = false;
    yield* emitString(key);
    buffer += ':';
    yield* emitValue(entry);
  }

  yield* flush();
}

export const encodeJsonBody = (value: unknown): Uint8Array => {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for (const chunk of jsonByteChunks(value)) {
    if (chunk.byteLength === 0) continue;
    chunks.push(chunk);
    totalLength += chunk.byteLength;
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

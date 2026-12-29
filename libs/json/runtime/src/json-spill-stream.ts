import { signalAbortReason } from '@floway-dev/http';
import {
  createLazyText,
  decodeCanonicalBase64,
  extractInlineUrlPrefix,
  jsonEscapedUtf8ByteLength,
  matchInlineDataUrlPrefix,
  MAX_INLINE_DATA_URL_HEADER_CHARS,
  parseJsonNumberToken,
  sliceEndOutsideSurrogatePair,
  type ExternalBlobEncoding,
  type ExternalBlobRef,
  type ExternalBlobTextHasher,
  type LazyTextChunk,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  createSha256Hasher,
  type FileStore,
  type Sha256Hasher,
} from '@floway-dev/platform';

const DEFAULT_JSON_SPILL_THRESHOLD_BYTES = 128 * 1024;
const JSON_STRING_SPECIAL = /["\\\u0000-\u001f]/g;
// Bounded slice size (exact multiple of 4 for Base64 quanta -> 48 KiB raw bytes).
const SPILL_WRITE_SLICE_CHARS = 64 * 1024;
// Detaches V8 `SlicedString` parent pointers so short retained substrings
// (such as buffered `data:` prefixes or keys sliced from decoded network chunks)
// cannot pin large parent strings on the heap for the lifetime of the parsed
// payload.
// https://github.com/v8/v8/blob/ad1a65ec399380e298e2f84ae6b04e574762cff8/src/objects/string.h#L1240
const V8_SLICED_STRING_MIN_LENGTH = 13;

const textEncoder = new TextEncoder();

const detachString = (text: string): string => {
  const len = text.length;
  if (len < V8_SLICED_STRING_MIN_LENGTH) return text;
  let out = '';
  for (let offset = 0; offset < len; offset += 8192) {
    const end = Math.min(len, offset + 8192);
    const codes = new Array<number>(end - offset);
    for (let i = offset; i < end; i += 1) {
      codes[i - offset] = text.charCodeAt(i);
    }
    out += String.fromCharCode(...codes);
  }
  return out;
};

export class JsonStreamParseError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'JsonStreamParseError';
  }
}

export interface JsonSpillStreamParserOptions {
  readonly fileStore: FileStore;
  readonly allocatePackFileKey: () => Promise<string>;
  readonly createTextHasher?: () => ExternalBlobTextHasher;
  readonly thresholdBytes?: number;
  readonly nonSpilledKeys?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
}

export interface JsonSpillStreamParser {
  feed(chunk: Uint8Array): Promise<void>;
  finish(): Promise<unknown>;
  abort(reason?: unknown): Promise<void>;
}

const isWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

const isDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;

const hexDigitValue = (code: number): number => {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
};

const isBase64DataChar = (code: number): boolean =>
  (code >= 0x41 && code <= 0x5a)
  || (code >= 0x61 && code <= 0x7a)
  || (code >= 0x30 && code <= 0x39)
  || code === 0x2b
  || code === 0x2f;

const utf8ByteLengthOfWellFormed = (text: string): number => {
  let bytes = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

const isValidCanonicalBase64Prefix = (value: string): boolean => {
  const len = value.length;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (isBase64DataChar(code)) continue;
    if (code !== 0x3d) return false;
    const mod = i & 3;
    if (mod === 2) {
      if (i === len - 1) {
        return decodeCanonicalBase64(`${value.slice(i - 2)}=`) !== null;
      }
      if (i === len - 2 && value.charCodeAt(i + 1) === 0x3d) {
        return decodeCanonicalBase64(value.slice(i - 2)) !== null;
      }
      return false;
    }
    if (mod === 3 && i === len - 1) {
      return decodeCanonicalBase64(value.slice(i - 3)) !== null;
    }
    return false;
  }
  return true;
};

interface SpillStreamWriter {
  readonly fileKey: string;
  write(chunk: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

const openSpillStreamWriter = (
  fileStore: FileStore,
  fileKey: string,
): SpillStreamWriter => {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    { highWaterMark: 1 },
    { highWaterMark: 0 },
  );
  const writer = writable.getWriter();

  const putPromise = fileStore.putStream(fileKey, readable).catch(error => {
    // Unblock any pending `writer.write()` if a FileStore rejected before
    // reading or cancelling `readable`.
    void writer.abort(error).catch(() => {});
    throw error;
  });
  void putPromise.catch(() => {});

  return {
    fileKey,
    async write(chunk: Uint8Array): Promise<void> {
      try {
        await writer.write(chunk);
      } catch (error) {
        await putPromise;
        throw error;
      }
    },
    async finish(): Promise<void> {
      try {
        let closeError: { readonly value: unknown } | null = null;
        try {
          await writer.close();
        } catch (error) {
          closeError = { value: error };
        }
        await putPromise;
        if (closeError !== null) throw closeError.value;
      } finally {
        writer.releaseLock();
      }
    },
    async abort(reason?: unknown): Promise<void> {
      try {
        await writer.abort(reason).catch(() => {});
        await putPromise.catch(() => {});
      } finally {
        writer.releaseLock();
      }
    },
  };
};

// Streams every spilled slice in a parsed JSON document sequentially into one
// lazily opened pack object so multi-blob requests pay one staging write and
// bounded multipart upload round-trips instead of one write per field.
class SpillPackWriter {
  private writer: SpillStreamWriter | null = null;
  private bytesWritten = 0;

  constructor(private readonly options: JsonSpillStreamParserOptions) {}

  async beginSlice(): Promise<{ readonly fileKey: string; readonly byteOffset: number }> {
    if (this.writer === null) {
      const fileKey = await this.options.allocatePackFileKey();
      this.writer = openSpillStreamWriter(this.options.fileStore, fileKey);
    }
    return { fileKey: this.writer.fileKey, byteOffset: this.bytesWritten };
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (chunk.byteLength === 0) return;
    await this.writer!.write(chunk);
    this.bytesWritten += chunk.byteLength;
  }

  async finish(): Promise<void> {
    const active = this.writer;
    this.writer = null;
    if (active !== null) {
      await active.finish();
    }
  }

  async abort(reason?: unknown): Promise<void> {
    const active = this.writer;
    this.writer = null;
    if (active !== null) {
      await active.abort(reason);
    }
  }
}

// Finalizes the active prefix slice on late non-canonical Base64 characters or
// lone UTF-16 surrogates and appends the remainder as subsequent `LazyText`
// rope chunks into the same pack stream with zero storage read-back.
class StringValueSpiller {
  private mode: 'buffering' | 'buffering-utf8' | 'inline' | 'utf8' | 'base64' = 'buffering';
  private completedChunks: LazyTextChunk[] = [];
  private bufferParts: string[] = [];
  private bufferChars = 0;
  private exactCounting = false;
  private bufferedUtf8Bytes = 0;

  private activeFileKey: string | null = null;
  private activeByteOffset = 0;
  private sha256Hasher: Sha256Hasher | null = null;
  private textHasher: ExternalBlobTextHasher | null = null;
  private rawByteLength = 0;
  private textByteLength = 0;
  private jsonEscapedByteLength = 0;
  private b64Carry = '';
  private b64SawPadding = false;

  constructor(
    eligible: boolean,
    private readonly thresholdBytes: number,
    private readonly pack: SpillPackWriter,
    private readonly options: JsonSpillStreamParserOptions,
  ) {
    if (!eligible) {
      this.mode = 'inline';
    }
  }

  private clearBuffer(): void {
    this.bufferParts = [];
    this.bufferChars = 0;
    this.exactCounting = false;
    this.bufferedUtf8Bytes = 0;
  }

  private takeBufferedText(): string {
    const text = this.bufferParts.length <= 1 ? (this.bufferParts[0] ?? '') : this.bufferParts.join('');
    this.clearBuffer();
    return text;
  }

  private pushInlineChunk(text: string): void {
    if (text.length === 0) return;
    this.completedChunks.push({ kind: 'inline', text: detachString(text) });
  }

  private finishInlineTail(): TextValue {
    const singlePart = this.bufferParts.length === 1;
    const tail = this.takeBufferedText();
    if (this.completedChunks.length === 0) {
      return singlePart ? detachString(tail) : tail;
    }
    this.pushInlineChunk(tail);
    return createLazyText(this.completedChunks);
  }

  private appendBuffer(text: string): void {
    this.bufferParts.push(text);
    this.bufferChars += text.length;
    if (this.exactCounting) {
      this.bufferedUtf8Bytes += utf8ByteLengthOfWellFormed(text);
    } else if (this.bufferChars * 3 >= this.thresholdBytes) {
      this.exactCounting = true;
      let bytes = 0;
      for (const part of this.bufferParts) bytes += utf8ByteLengthOfWellFormed(part);
      this.bufferedUtf8Bytes = bytes;
    }
  }

  async pushText(text: string): Promise<void> {
    if (text.length === 0) return;

    if (this.mode === 'inline') {
      this.bufferParts.push(text);
      return;
    }

    if (this.mode === 'buffering' || this.mode === 'buffering-utf8') {
      this.appendBuffer(text);
      if (this.exactCounting && this.bufferedUtf8Bytes >= this.thresholdBytes) {
        if (this.mode === 'buffering') {
          await this.maybeBeginInitialSpill();
        } else {
          await this.beginUtf8TailSpill();
        }
      }
      return;
    }

    if (this.mode === 'utf8') {
      await this.writeUtf8Chunk(text);
      return;
    }

    await this.writeBase64Chunk(text);
  }

  async pushLoneSurrogate(unit: string): Promise<void> {
    if (this.mode === 'inline') {
      this.bufferParts.push(unit);
      return;
    }

    if (this.mode === 'buffering' || this.mode === 'buffering-utf8') {
      this.pushInlineChunk(this.takeBufferedText());
      this.pushInlineChunk(unit);
      this.mode = 'buffering-utf8';
      return;
    }

    if (this.mode === 'utf8') {
      this.closeActiveBlob('utf8');
      this.pushInlineChunk(unit);
      this.mode = 'buffering-utf8';
      return;
    }

    this.closeActiveBlob('base64-binary');
    const carry = this.b64Carry;
    this.b64Carry = '';
    this.b64SawPadding = false;
    this.pushInlineChunk(carry);
    this.pushInlineChunk(unit);
    this.mode = 'buffering-utf8';
  }

  async finish(): Promise<TextValue> {
    if (this.mode === 'inline') {
      return this.finishInlineTail();
    }

    if (this.mode === 'buffering' || this.mode === 'buffering-utf8') {
      if (this.exactCounting && this.bufferedUtf8Bytes >= this.thresholdBytes) {
        const tail = this.takeBufferedText();
        // Buffered past threshold only while waiting to finish a bounded `data:`
        // header or short base64 payload; spill the remaining text as UTF-8.
        if (this.mode === 'buffering') {
          await this.startUtf8SpillWithOptionalPrefix(tail);
        } else {
          await this.startBlobSpill('utf8');
          await this.writeUtf8Chunk(tail);
        }
        this.closeActiveBlob('utf8');
        return createLazyText(this.completedChunks);
      }
      return this.finishInlineTail();
    }

    if (this.mode === 'utf8') {
      this.closeActiveBlob('utf8');
      return createLazyText(this.completedChunks);
    }

    this.closeActiveBlob('base64-binary');
    if (this.b64Carry.length > 0) {
      const trailing = this.b64Carry;
      this.b64Carry = '';
      this.b64SawPadding = false;
      this.pushInlineChunk(trailing);
    }
    return createLazyText(this.completedChunks);
  }

  clear(): void {
    this.activeFileKey = null;
    this.bufferParts = [];
    this.completedChunks = [];
  }

  private async maybeBeginInitialSpill(): Promise<void> {
    const prefix = this.bufferParts.length === 1 ? this.bufferParts[0]! : this.bufferParts.join('');
    const minBase64Chars = Math.max(4, this.thresholdBytes);

    if (prefix.length >= 5 && prefix.slice(0, 5).toLowerCase() === 'data:') {
      const comma = prefix.indexOf(',');
      if (comma === -1) {
        if (prefix.length < MAX_INLINE_DATA_URL_HEADER_CHARS) {
          this.bufferParts = [prefix];
          return;
        }
      } else if (comma + 1 <= MAX_INLINE_DATA_URL_HEADER_CHARS) {
        const dataUrl = matchInlineDataUrlPrefix(prefix);
        if (dataUrl !== null) {
          if (dataUrl.rest.length < minBase64Chars) {
            if (isValidCanonicalBase64Prefix(dataUrl.rest)) {
              this.bufferParts = [prefix];
              return;
            }
          } else {
            this.clearBuffer();
            this.pushInlineChunk(dataUrl.header);
            if (isValidCanonicalBase64Prefix(dataUrl.rest)) {
              await this.startBlobSpill('base64-binary');
              await this.writeBase64Chunk(dataUrl.rest);
            } else {
              await this.startBlobSpill('utf8');
              await this.writeUtf8Chunk(dataUrl.rest);
            }
            return;
          }
        }
      }
    }

    this.clearBuffer();
    if (prefix.length >= minBase64Chars && isValidCanonicalBase64Prefix(prefix)) {
      await this.startBlobSpill('base64-binary');
      await this.writeBase64Chunk(prefix);
      return;
    }

    await this.startUtf8SpillWithOptionalPrefix(prefix);
  }

  private async beginUtf8TailSpill(): Promise<void> {
    const text = this.takeBufferedText();
    await this.startBlobSpill('utf8');
    await this.writeUtf8Chunk(text);
  }

  private async startUtf8SpillWithOptionalPrefix(text: string): Promise<void> {
    // Preserve short `data:` headers and RFC 3986 URL schemes inline so
    // downstream `isDataURL` / URL scheme checks run in O(1) without reading
    // the spilled UTF-8 blob.
    const urlPrefix = extractInlineUrlPrefix(text);
    if (urlPrefix !== null && urlPrefix.length < text.length) {
      this.pushInlineChunk(urlPrefix);
      await this.startBlobSpill('utf8');
      await this.writeUtf8Chunk(text.slice(urlPrefix.length));
      return;
    }
    await this.startBlobSpill('utf8');
    await this.writeUtf8Chunk(text);
  }

  private async startBlobSpill(encoding: ExternalBlobEncoding): Promise<void> {
    const slice = await this.pack.beginSlice();
    this.activeFileKey = slice.fileKey;
    this.activeByteOffset = slice.byteOffset;
    this.sha256Hasher = createSha256Hasher();
    this.textHasher = this.options.createTextHasher?.() ?? null;
    this.rawByteLength = 0;
    this.textByteLength = 0;
    this.jsonEscapedByteLength = 0;
    this.b64Carry = '';
    this.b64SawPadding = false;
    this.mode = encoding === 'base64-binary' ? 'base64' : 'utf8';
  }

  private closeActiveBlob(encoding: ExternalBlobEncoding): void {
    const fileKey = this.activeFileKey!;
    this.activeFileKey = null;
    const textHash = this.textHasher?.digest();
    const blob: ExternalBlobRef = {
      fileKey,
      byteOffset: this.activeByteOffset,
      encoding,
      rawByteLength: this.rawByteLength,
      textByteLength: this.textByteLength,
      jsonEscapedByteLength: encoding === 'base64-binary' ? this.textByteLength : this.jsonEscapedByteLength,
      sha256: this.sha256Hasher!.digestHex(),
      ...(textHash === undefined ? {} : { textHash }),
    };
    this.sha256Hasher = null;
    this.textHasher = null;
    this.completedChunks.push({ kind: 'blob', blob });
  }

  private async writeUtf8Chunk(text: string): Promise<void> {
    for (let offset = 0; offset < text.length;) {
      const end = sliceEndOutsideSurrogatePair(text, offset, SPILL_WRITE_SLICE_CHARS);
      const slice = offset === 0 && end === text.length ? text : text.slice(offset, end);
      offset = end;
      const bytes = textEncoder.encode(slice);
      this.sha256Hasher!.update(bytes);
      this.textHasher?.updateBytes(bytes);
      this.rawByteLength += bytes.byteLength;
      this.textByteLength += bytes.byteLength;
      this.jsonEscapedByteLength += jsonEscapedUtf8ByteLength(bytes);
      await this.pack.write(bytes);
    }
  }

  private async closeBase64AndResumeUtf8(remainder: string): Promise<void> {
    this.closeActiveBlob('base64-binary');
    this.b64Carry = '';
    this.b64SawPadding = false;
    this.mode = 'buffering-utf8';
    await this.pushText(remainder);
  }

  private async writeBase64Chunk(text: string): Promise<void> {
    if (this.b64SawPadding) {
      await this.closeBase64AndResumeUtf8(text);
      return;
    }

    const combined = this.b64Carry.length > 0 ? this.b64Carry + text : text;
    this.b64Carry = '';

    let offset = 0;
    while (offset + 4 <= combined.length) {
      const remainingQuanta = (combined.length - offset) & ~3;
      const sliceLen = Math.min(remainingQuanta, SPILL_WRITE_SLICE_CHARS);
      const segment = combined.slice(offset, offset + sliceLen);
      const decoded = decodeCanonicalBase64(segment);
      if (decoded === null) {
        await this.closeBase64AndResumeUtf8(combined.slice(offset));
        return;
      }
      this.sha256Hasher!.update(decoded);
      this.textHasher?.updateUtf8(segment);
      this.rawByteLength += decoded.byteLength;
      this.textByteLength += segment.length;
      await this.pack.write(decoded);
      offset += sliceLen;

      if (segment.charCodeAt(segment.length - 1) === 0x3d) {
        this.b64SawPadding = true;
        if (offset < combined.length) {
          await this.closeBase64AndResumeUtf8(combined.slice(offset));
        }
        return;
      }
    }

    const rem = offset < combined.length ? combined.slice(offset) : '';
    if (rem.length === 0) return;
    if (!isValidCanonicalBase64Prefix(rem)) {
      await this.closeBase64AndResumeUtf8(rem);
      return;
    }
    this.b64Carry = rem;
  }
}

type ContainerFrame =
  | {
    readonly kind: 'object';
    readonly value: Record<string, unknown>;
    currentKey: string;
    readonly ancestorNonSpilled: boolean;
  }
  | {
    readonly kind: 'array';
    readonly value: unknown[];
    readonly ancestorNonSpilled: boolean;
  };

type StructuralState =
  | 'value'
  | 'array-first'
  | 'object-first'
  | 'object-key'
  | 'object-colon'
  | 'after-value'
  | 'eof';

type NumberState =
  | 'after-minus'
  | 'int-zero'
  | 'int-digits'
  | 'frac-start'
  | 'frac-digits'
  | 'exp-sign'
  | 'exp-start'
  | 'exp-digits';

type StringSubState = 'normal' | 'escape' | 'unicode';

const isAcceptingNumberState = (state: NumberState): boolean =>
  state === 'int-zero' || state === 'int-digits' || state === 'frac-digits' || state === 'exp-digits';

export const createJsonSpillStreamParser = (
  options: JsonSpillStreamParserOptions,
): JsonSpillStreamParser => {
  const thresholdBytes = options.thresholdBytes ?? DEFAULT_JSON_SPILL_THRESHOLD_BYTES;
  const nonSpilledKeys = options.nonSpilledKeys;
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  const pack = new SpillPackWriter(options);

  const containers: ContainerFrame[] = [];
  let rootValue: unknown = undefined;

  let tokenMode: 'structural' | 'string' | 'number' | 'literal' = 'structural';
  let structuralState: StructuralState = 'value';

  let stringRole: 'key' | 'value' = 'value';
  let stringSubState: StringSubState = 'normal';
  let unicodeHexCount = 0;
  let unicodeHexValue = 0;
  let pendingHighSurrogate: number | null = null;
  let activeSpiller: StringValueSpiller | null = null;

  let numberState: NumberState = 'int-zero';
  let numberBuffer = '';

  let literalTarget = '';
  let literalIndex = 0;
  let literalValue: boolean | null = null;

  const abort = async (reason?: unknown): Promise<void> => {
    const spiller = activeSpiller;
    activeSpiller = null;
    if (spiller !== null) {
      spiller.clear();
    }
    await pack.abort(reason);
  };

  const checkAborted = async (): Promise<void> => {
    if (!options.signal?.aborted) return;
    const reason = signalAbortReason(options.signal);
    await abort(reason);
    throw reason;
  };

  const invalidJson: (message: string) => never = message => {
    throw new JsonStreamParseError(message);
  };

  const isCurrentValueNonSpilled = (): boolean => {
    if (containers.length === 0) return false;
    const parent = containers[containers.length - 1]!;
    if (parent.ancestorNonSpilled) return true;
    return parent.kind === 'object' && nonSpilledKeys?.has(parent.currentKey) === true;
  };

  const completeValue = (value: unknown): void => {
    if (containers.length === 0) {
      rootValue = value;
      structuralState = 'eof';
      return;
    }
    const frame = containers[containers.length - 1]!;
    if (frame.kind === 'array') {
      frame.value.push(value);
    } else {
      if (frame.currentKey === '__proto__') {
        Object.defineProperty(frame.value, '__proto__', {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        frame.value[frame.currentKey] = value;
      }
      frame.currentKey = '';
    }
    structuralState = 'after-value';
  };

  const startString = (role: 'key' | 'value'): void => {
    tokenMode = 'string';
    stringRole = role;
    stringSubState = 'normal';
    unicodeHexCount = 0;
    unicodeHexValue = 0;
    pendingHighSurrogate = null;
    activeSpiller = new StringValueSpiller(
      role === 'value' && !isCurrentValueNonSpilled(),
      thresholdBytes,
      pack,
      options,
    );
  };

  const flushPendingHighSurrogate = async (): Promise<void> => {
    if (pendingHighSurrogate === null) return;
    const lone = String.fromCharCode(pendingHighSurrogate);
    pendingHighSurrogate = null;
    await activeSpiller!.pushLoneSurrogate(lone);
  };

  const finishString = async (): Promise<void> => {
    await flushPendingHighSurrogate();
    const spiller = activeSpiller!;
    activeSpiller = null;
    const value = await spiller.finish();
    tokenMode = 'structural';
    if (stringRole === 'key') {
      const frame = containers[containers.length - 1]!;
      if (frame.kind !== 'object') {
        throw new Error('Invariant violation: unexpected object key outside object');
      }
      frame.currentKey = value as string;
      structuralState = 'object-colon';
    } else {
      completeValue(value);
    }
  };

  const finishNumber = (tail = ''): void => {
    const source = tail.length > 0 ? numberBuffer + tail : numberBuffer;
    numberBuffer = '';
    tokenMode = 'structural';
    completeValue(parseJsonNumberToken(detachString(source)));
  };

  const processStringChunk = async (chunk: string, startPos: number): Promise<number> => {
    let pos = startPos;
    const len = chunk.length;

    while (pos < len) {
      if (stringSubState === 'normal') {
        JSON_STRING_SPECIAL.lastIndex = pos;
        const match = JSON_STRING_SPECIAL.exec(chunk);
        if (match === null) {
          await flushPendingHighSurrogate();
          const slice = pos === 0 ? chunk : chunk.slice(pos);
          await activeSpiller!.pushText(slice);
          return len;
        }
        const hit = match.index;
        if (hit > pos) {
          await flushPendingHighSurrogate();
          await activeSpiller!.pushText(chunk.slice(pos, hit));
        }
        const code = chunk.charCodeAt(hit);
        if (code === 0x22) {
          await finishString();
          return hit + 1;
        }
        if (code === 0x5c) {
          stringSubState = 'escape';
          pos = hit + 1;
          continue;
        }
        invalidJson(`Unescaped control character U+${code.toString(16).padStart(4, '0')} in JSON string`);
      }

      if (stringSubState === 'escape') {
        const code = chunk.charCodeAt(pos);
        pos += 1;
        if (code === 0x75) {
          stringSubState = 'unicode';
          unicodeHexCount = 0;
          unicodeHexValue = 0;
          continue;
        }
        let escaped: string;
        switch (code) {
        case 0x22: escaped = '"'; break;
        case 0x5c: escaped = '\\'; break;
        case 0x2f: escaped = '/'; break;
        case 0x62: escaped = '\b'; break;
        case 0x66: escaped = '\f'; break;
        case 0x6e: escaped = '\n'; break;
        case 0x72: escaped = '\r'; break;
        case 0x74: escaped = '\t'; break;
        default:
          invalidJson(`Invalid JSON string escape \\${String.fromCharCode(code)}`);
        }
        await flushPendingHighSurrogate();
        await activeSpiller!.pushText(escaped);
        stringSubState = 'normal';
        continue;
      }

      const digit = hexDigitValue(chunk.charCodeAt(pos));
      if (digit === -1) invalidJson('Invalid \\uXXXX escape in JSON string');
      unicodeHexValue = (unicodeHexValue << 4) | digit;
      unicodeHexCount += 1;
      pos += 1;
      if (unicodeHexCount === 4) {
        const unit = unicodeHexValue;
        stringSubState = 'normal';
        if (unit >= 0xd800 && unit <= 0xdbff) {
          await flushPendingHighSurrogate();
          pendingHighSurrogate = unit;
        } else if (unit >= 0xdc00 && unit <= 0xdfff) {
          if (pendingHighSurrogate !== null) {
            const pair = String.fromCharCode(pendingHighSurrogate, unit);
            pendingHighSurrogate = null;
            await activeSpiller!.pushText(pair);
          } else {
            await activeSpiller!.pushLoneSurrogate(String.fromCharCode(unit));
          }
        } else {
          await flushPendingHighSurrogate();
          await activeSpiller!.pushText(String.fromCharCode(unit));
        }
      }
    }

    return len;
  };

  const processNumberChunk = (chunk: string, startPos: number): number => {
    let pos = startPos;
    const len = chunk.length;

    while (pos < len) {
      const code = chunk.charCodeAt(pos);
      switch (numberState) {
      case 'after-minus':
        if (code === 0x30) {
          numberState = 'int-zero';
          pos += 1;
        } else if (code >= 0x31 && code <= 0x39) {
          numberState = 'int-digits';
          pos += 1;
        } else {
          invalidJson('Expected digit after minus sign in JSON number');
        }
        break;
      case 'int-zero':
        if (code === 0x2e) {
          numberState = 'frac-start';
          pos += 1;
        } else if (code === 0x65 || code === 0x45) {
          numberState = 'exp-sign';
          pos += 1;
        } else if (isDigit(code)) {
          invalidJson('Leading zeros are not allowed in JSON numbers');
        } else {
          finishNumber(chunk.slice(startPos, pos));
          return pos;
        }
        break;
      case 'int-digits':
        if (isDigit(code)) {
          pos += 1;
        } else if (code === 0x2e) {
          numberState = 'frac-start';
          pos += 1;
        } else if (code === 0x65 || code === 0x45) {
          numberState = 'exp-sign';
          pos += 1;
        } else {
          finishNumber(chunk.slice(startPos, pos));
          return pos;
        }
        break;
      case 'frac-start':
        if (isDigit(code)) {
          numberState = 'frac-digits';
          pos += 1;
        } else {
          invalidJson('Expected fractional digits after decimal point in JSON number');
        }
        break;
      case 'frac-digits':
        if (isDigit(code)) {
          pos += 1;
        } else if (code === 0x65 || code === 0x45) {
          numberState = 'exp-sign';
          pos += 1;
        } else {
          finishNumber(chunk.slice(startPos, pos));
          return pos;
        }
        break;
      case 'exp-sign':
        if (code === 0x2b || code === 0x2d) {
          numberState = 'exp-start';
          pos += 1;
        } else if (isDigit(code)) {
          numberState = 'exp-digits';
          pos += 1;
        } else {
          invalidJson('Expected exponent digits in JSON number');
        }
        break;
      case 'exp-start':
        if (isDigit(code)) {
          numberState = 'exp-digits';
          pos += 1;
        } else {
          invalidJson('Expected exponent digits after sign in JSON number');
        }
        break;
      case 'exp-digits':
        if (isDigit(code)) {
          pos += 1;
        } else {
          finishNumber(chunk.slice(startPos, pos));
          return pos;
        }
        break;
      }
    }

    if (pos > startPos) {
      numberBuffer += chunk.slice(startPos, pos);
    }
    return pos;
  };

  const processLiteralChunk = (chunk: string, startPos: number): number => {
    let pos = startPos;
    const len = chunk.length;
    while (pos < len) {
      if (chunk.charCodeAt(pos) !== literalTarget.charCodeAt(literalIndex)) {
        invalidJson(`Unexpected token in JSON literal '${literalTarget}'`);
      }
      pos += 1;
      literalIndex += 1;
      if (literalIndex === literalTarget.length) {
        tokenMode = 'structural';
        completeValue(literalValue);
        return pos;
      }
    }
    return pos;
  };

  const startValueAt = (code: number): void => {
    if (code === 0x7b) {
      containers.push({
        kind: 'object',
        value: {},
        currentKey: '',
        ancestorNonSpilled: isCurrentValueNonSpilled(),
      });
      structuralState = 'object-first';
      return;
    }
    if (code === 0x5b) {
      containers.push({
        kind: 'array',
        value: [],
        ancestorNonSpilled: isCurrentValueNonSpilled(),
      });
      structuralState = 'array-first';
      return;
    }
    if (code === 0x22) {
      startString('value');
      return;
    }
    if (code === 0x2d) {
      tokenMode = 'number';
      numberState = 'after-minus';
      numberBuffer = '-';
      return;
    }
    if (code === 0x30) {
      tokenMode = 'number';
      numberState = 'int-zero';
      numberBuffer = '0';
      return;
    }
    if (code >= 0x31 && code <= 0x39) {
      tokenMode = 'number';
      numberState = 'int-digits';
      numberBuffer = String.fromCharCode(code);
      return;
    }
    if (code === 0x74) {
      tokenMode = 'literal';
      literalTarget = 'true';
      literalIndex = 1;
      literalValue = true;
      return;
    }
    if (code === 0x66) {
      tokenMode = 'literal';
      literalTarget = 'false';
      literalIndex = 1;
      literalValue = false;
      return;
    }
    if (code === 0x6e) {
      tokenMode = 'literal';
      literalTarget = 'null';
      literalIndex = 1;
      literalValue = null;
      return;
    }
    invalidJson(`Unexpected token '${String.fromCharCode(code)}' in JSON`);
  };

  const processText = async (chunk: string): Promise<void> => {
    let pos = 0;
    const len = chunk.length;

    while (pos < len) {
      if (tokenMode === 'string') {
        pos = await processStringChunk(chunk, pos);
        continue;
      }
      if (tokenMode === 'number') {
        pos = processNumberChunk(chunk, pos);
        continue;
      }
      if (tokenMode === 'literal') {
        pos = processLiteralChunk(chunk, pos);
        continue;
      }

      while (pos < len && isWhitespace(chunk.charCodeAt(pos))) pos += 1;
      if (pos >= len) break;

      const code = chunk.charCodeAt(pos);
      pos += 1;

      switch (structuralState) {
      case 'value':
        startValueAt(code);
        break;
      case 'array-first':
        if (code === 0x5d) {
          const frame = containers.pop()!;
          completeValue(frame.value);
        } else {
          startValueAt(code);
        }
        break;
      case 'object-first':
        if (code === 0x7d) {
          const frame = containers.pop()!;
          completeValue(frame.value);
        } else if (code === 0x22) {
          startString('key');
        } else {
          invalidJson(`Expected object key or '}', got '${String.fromCharCode(code)}'`);
        }
        break;
      case 'object-key':
        if (code === 0x22) {
          startString('key');
        } else {
          invalidJson(`Expected object key after ',', got '${String.fromCharCode(code)}'`);
        }
        break;
      case 'object-colon':
        if (code === 0x3a) {
          structuralState = 'value';
        } else {
          invalidJson(`Expected ':' after object key, got '${String.fromCharCode(code)}'`);
        }
        break;
      case 'after-value': {
        const frame = containers[containers.length - 1]!;
        if (frame.kind === 'array') {
          if (code === 0x2c) {
            structuralState = 'value';
          } else if (code === 0x5d) {
            containers.pop();
            completeValue(frame.value);
          } else {
            invalidJson(`Expected ',' or ']' in JSON array, got '${String.fromCharCode(code)}'`);
          }
        } else if (code === 0x2c) {
          structuralState = 'object-key';
        } else if (code === 0x7d) {
          containers.pop();
          completeValue(frame.value);
        } else {
          invalidJson(`Expected ',' or '}' in JSON object, got '${String.fromCharCode(code)}'`);
        }
        break;
      }
      case 'eof':
        invalidJson(`Unexpected trailing token '${String.fromCharCode(code)}' after JSON value`);
      }
    }
  };

  return {
    async feed(chunk: Uint8Array): Promise<void> {
      await checkAborted();
      if (chunk.byteLength === 0) return;
      let decoded: string;
      try {
        decoded = utf8Decoder.decode(chunk, { stream: true });
      } catch (cause) {
        await abort(cause);
        throw new JsonStreamParseError('Invalid UTF-8 byte sequence in JSON stream', { cause });
      }
      if (decoded.length === 0) return;
      try {
        await processText(decoded);
      } catch (error) {
        await abort(error);
        throw error;
      }
    },

    async finish(): Promise<unknown> {
      await checkAborted();
      let tail: string;
      try {
        tail = utf8Decoder.decode();
      } catch (cause) {
        await abort(cause);
        throw new JsonStreamParseError('Incomplete UTF-8 byte sequence at end of JSON stream', { cause });
      }
      try {
        if (tail.length > 0) {
          await processText(tail);
        }
        if (tokenMode === 'number') {
          if (!isAcceptingNumberState(numberState)) {
            invalidJson('Incomplete JSON number at end of input');
          }
          finishNumber();
        }
        if (structuralState !== 'eof') {
          invalidJson('Unexpected end of JSON input');
        }
        await pack.finish();
        return rootValue;
      } catch (error) {
        await abort(error);
        throw error;
      }
    },

    abort,
  };
};

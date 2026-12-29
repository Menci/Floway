import { signalAbortReason } from '@floway-dev/http';
import {
  canSpillStringAtSchema,
  createLazyText,
  decodeCanonicalBase64,
  extractInlineUrlPrefix,
  jsonEscapedUtf8ByteLength,
  matchInlineDataUrlPrefix,
  MAX_INLINE_DATA_URL_HEADER_CHARS,
  parseJsonNumberToken,
  sliceEndOutsideSurrogatePair,
  spillSchemaForArrayItem,
  spillSchemaForObjectField,
  type ExternalBlobEncoding,
  type ExternalBlobRef,
  type ExternalBlobTextHasher,
  type JsonSpillSchema,
  type LazyTextChunk,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  openFileStoreWriteStream,
  type FileStore,
  type FileStoreWriteStream,
} from '@floway-dev/platform';

const DEFAULT_JSON_SPILL_THRESHOLD_BYTES = 128 * 1024;
const RAW_JSON_STRING_NEEDS_PARSE = /[\\\u0000-\u001f]/;
const NEEDS_JSON_ESCAPE_PATTERN = /[\\"\u0000-\u001f]/;
const NON_ASCII_PATTERN = /[^\x00-\x7f]/;
const SHORT_BASE64_DATA_PATTERN = /^[A-Za-z0-9+/]{0,3}$/;
const FOUR_HEX_DIGITS_PATTERN = /^[0-9a-fA-F]{4}$/;
// Must be a multiple of 4 so Base64 write slices align on 4-char quanta (48 KiB decoded).
const SPILL_WRITE_SLICE_CHARS = 64 * 1024;
const UTF8_COALESCE_CHARS = 32 * 1024;

const EMPTY_BYTES = new Uint8Array(0);
const textEncoder = new TextEncoder();
// Preserve leading U+FEFF verbatim when copying strings through UTF-8 to detach
// V8 SlicedString parent pointers.
const utf8DetachDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

// V8's `SlicedString::kMinLength`: shorter slices are copied directly rather
// than pinning a parent string.
// https://github.com/v8/v8/blob/ad1a65ec399380e298e2f84ae6b04e574762cff8/src/objects/string.h#L1240
const V8_SLICED_STRING_MIN_LENGTH = 13;

// Detaches V8 `SlicedString` parent pointers so retained substrings cannot pin
// large decoded chunk strings on the heap.
const detachString = (text: string): string => {
  const len = text.length;
  if (len < V8_SLICED_STRING_MIN_LENGTH) return text;
  if (text.isWellFormed()) {
    return utf8DetachDecoder.decode(textEncoder.encode(text));
  }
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

const joinDetachedParts = (parts: readonly string[], singleAlreadyDetached: boolean): string =>
  parts.length === 0
    ? ''
    : parts.length === 1
      ? (singleAlreadyDetached ? parts[0]! : detachString(parts[0]!))
      : parts.join('');

export class JsonStreamParseError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'JsonStreamParseError';
  }
}

export interface JsonSpillStreamParserOptions {
  readonly fileStore: FileStore;
  readonly allocateFileKey: (encoding: ExternalBlobEncoding) => string | Promise<string>;
  readonly spillSchema: JsonSpillSchema;
  readonly createTextHasher?: () => ExternalBlobTextHasher;
  readonly thresholdBytes?: number;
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

const countPrecedingBackslashes = (text: string, index: number, floor: number): number => {
  let count = 0;
  for (let i = index - 1; i >= floor && text.charCodeAt(i) === 0x5c; i -= 1) {
    count += 1;
  }
  return count;
};

const findClosingQuote = (text: string, start: number): number => {
  let pos = start;
  while (pos < text.length) {
    const quote = text.indexOf('"', pos);
    if (quote === -1) return -1;
    if ((countPrecedingBackslashes(text, quote, start) & 1) === 0) {
      return quote;
    }
    pos = quote + 1;
  }
  return -1;
};

// Finds the longest prefix of an unterminated raw JSON string chunk safe to
// decode independently: holds trailing incomplete escapes (`\`, `\u`..`\uXXX`)
// and any trailing high-surrogate escape (`\uD800`..`\uDBFF`) so a surrogate
// pair split across chunks decodes intact.
const safeStringChunkCut = (text: string, start: number): number => {
  let cut = text.length;
  if ((countPrecedingBackslashes(text, cut, start) & 1) === 1) {
    cut -= 1;
  } else {
    const minIncomplete = Math.max(start, cut - 5);
    const bs = text.lastIndexOf('\\', cut - 1);
    if (
      bs >= minIncomplete
      && bs + 1 < cut
      && text.charCodeAt(bs + 1) === 0x75
      && (countPrecedingBackslashes(text, bs, start) & 1) === 0
    ) {
      cut = bs;
    }
  }

  if (
    cut - start >= 6
    && text.charCodeAt(cut - 6) === 0x5c
    && text.charCodeAt(cut - 5) === 0x75
    && (countPrecedingBackslashes(text, cut - 6, start) & 1) === 0
  ) {
    const hex = text.slice(cut - 4, cut);
    if (FOUR_HEX_DIGITS_PATTERN.test(hex)) {
      const code = Number.parseInt(hex, 16);
      if (code >= 0xd800 && code <= 0xdbff) {
        cut -= 6;
      }
    }
  }

  return cut;
};

const decodeRawJsonStringSlice = (
  work: string,
  start: number,
  end: number,
  hasEnclosingQuotes: boolean,
): { readonly text: string; readonly detached: boolean } => {
  const raw = work.slice(start, end);
  if (!RAW_JSON_STRING_NEEDS_PARSE.test(raw)) {
    return { text: raw, detached: false };
  }
  try {
    const jsonLiteral = hasEnclosingQuotes ? work.slice(start - 1, end + 1) : `"${raw}"`;
    return { text: JSON.parse(jsonLiteral) as string, detached: true };
  } catch (cause) {
    throw new JsonStreamParseError('Invalid JSON string escape or control character', { cause });
  }
};

const utf8ByteLengthOfWellFormed = (text: string): number => {
  if (!NON_ASCII_PATTERN.test(text)) return text.length;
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

const isValidShortBase64Carry = (carry: string): boolean =>
  SHORT_BASE64_DATA_PATTERN.test(carry)
  || (carry.length === 3 && carry.charCodeAt(2) === 0x3d && decodeCanonicalBase64(`${carry}=`) !== null);

interface DecodedBase64Prefix {
  readonly aligned: string;
  readonly decoded: Uint8Array;
  readonly carry: string;
  readonly sawPadding: boolean;
}

const tryDecodeCanonicalBase64Prefix = (value: string): DecodedBase64Prefix | null => {
  const alignedLen = value.length & ~3;
  if (alignedLen === 0) {
    return isValidShortBase64Carry(value)
      ? { aligned: '', decoded: EMPTY_BYTES, carry: value, sawPadding: false }
      : null;
  }
  const aligned = alignedLen === value.length ? value : value.slice(0, alignedLen);
  const decoded = decodeCanonicalBase64(aligned);
  if (decoded === null) return null;
  const sawPadding = aligned.charCodeAt(alignedLen - 1) === 0x3d;
  const carry = alignedLen === value.length ? '' : value.slice(alignedLen);
  if (carry.length > 0 && (sawPadding || !isValidShortBase64Carry(carry))) {
    return null;
  }
  return { aligned, decoded, carry, sawPadding };
};

interface ActiveSpillBlob {
  readonly encoding: ExternalBlobEncoding;
  readonly writer: FileStoreWriteStream;
  readonly textHasher: ExternalBlobTextHasher | null;
  rawByteLength: number;
  textByteLength: number;
  jsonEscapedByteLength: number;
  b64Carry: string;
  b64SawPadding: boolean;
  utf8PendingParts: string[];
  utf8PendingChars: number;
}

// Finalizes the active prefix blob on late non-canonical Base64 characters or
// lone UTF-16 surrogates and appends the remainder as subsequent `LazyText`
// rope chunks with zero storage read-back.
class StringValueSpiller {
  private mode: 'buffering' | 'buffering-utf8' | 'utf8' | 'base64' = 'buffering';
  private completedChunks: LazyTextChunk[] = [];
  private bufferParts: string[] = [];
  private bufferSingleDetached = false;
  private bufferChars = 0;
  private hasNonAscii = false;
  private exactCounting = false;
  private bufferedUtf8Bytes = 0;
  private activeBlob: ActiveSpillBlob | null = null;

  constructor(
    private readonly thresholdBytes: number,
    private readonly options: JsonSpillStreamParserOptions,
  ) {}

  private clearBuffer(): void {
    this.bufferParts = [];
    this.bufferSingleDetached = false;
    this.bufferChars = 0;
    this.hasNonAscii = false;
    this.exactCounting = false;
    this.bufferedUtf8Bytes = 0;
  }

  private takeBufferedText(): string {
    const text = this.bufferParts.length <= 1 ? (this.bufferParts[0] ?? '') : this.bufferParts.join('');
    this.clearBuffer();
    return text;
  }

  private pushInlineChunk(text: string, detached = false): void {
    if (text.length === 0) return;
    this.completedChunks.push({ kind: 'inline', text: detached ? text : detachString(text) });
  }

  private finishInlineTail(): TextValue {
    const tail = joinDetachedParts(this.bufferParts, this.bufferSingleDetached);
    this.clearBuffer();
    if (this.completedChunks.length === 0) {
      return tail;
    }
    this.pushInlineChunk(tail, true);
    return createLazyText(this.completedChunks);
  }

  private appendBuffer(text: string, detached: boolean): void {
    if (this.bufferParts.length === 0) {
      this.bufferSingleDetached = detached;
    } else {
      this.bufferSingleDetached = false;
    }
    this.bufferParts.push(text);
    this.bufferChars += text.length;

    // Each UTF-16 code unit encodes to at least 1 UTF-8 byte, so reaching
    // `thresholdBytes` in characters guarantees the byte threshold is met
    // without scanning pure-ASCII payloads.
    if (this.bufferChars >= this.thresholdBytes) {
      this.exactCounting = true;
      this.bufferedUtf8Bytes = this.bufferChars;
      return;
    }
    if (!this.hasNonAscii && NON_ASCII_PATTERN.test(text)) {
      this.hasNonAscii = true;
    }
    if (!this.hasNonAscii) return;
    if (this.exactCounting) {
      this.bufferedUtf8Bytes += utf8ByteLengthOfWellFormed(text);
    } else if (this.bufferChars * 3 >= this.thresholdBytes) {
      this.exactCounting = true;
      let bytes = 0;
      for (const part of this.bufferParts) bytes += utf8ByteLengthOfWellFormed(part);
      this.bufferedUtf8Bytes = bytes;
    }
  }

  async pushText(text: string, detached = false): Promise<void> {
    if (this.mode === 'buffering' || this.mode === 'buffering-utf8') {
      this.appendBuffer(text, detached);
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
    if (this.mode === 'buffering' || this.mode === 'buffering-utf8') {
      const buffered = this.takeBufferedText();
      this.pushInlineChunk(buffered);
      this.pushInlineChunk(unit, true);
      this.mode = 'buffering-utf8';
      return;
    }

    if (this.mode === 'utf8') {
      await this.closeActiveBlob();
      this.pushInlineChunk(unit, true);
      this.mode = 'buffering-utf8';
      return;
    }

    const carry = this.activeBlob!.b64Carry;
    await this.closeActiveBlob();
    this.pushInlineChunk(carry);
    this.pushInlineChunk(unit, true);
    this.mode = 'buffering-utf8';
  }

  async finish(): Promise<TextValue> {
    if (this.mode === 'buffering' && this.exactCounting && this.bufferedUtf8Bytes >= this.thresholdBytes) {
      const tail = this.takeBufferedText();
      // Buffered past threshold only while waiting to finish a bounded `data:`
      // header or short base64 payload.
      await this.startUtf8SpillWithOptionalPrefix(tail);
      await this.closeActiveBlob();
      return createLazyText(this.completedChunks);
    }

    if (this.mode === 'buffering' || this.mode === 'buffering-utf8') {
      return this.finishInlineTail();
    }

    if (this.mode === 'utf8') {
      await this.closeActiveBlob();
      return createLazyText(this.completedChunks);
    }

    const trailing = this.activeBlob!.b64Carry;
    await this.closeActiveBlob();
    if (trailing.length > 0) {
      this.pushInlineChunk(trailing);
    }
    return createLazyText(this.completedChunks);
  }

  async abort(reason?: unknown): Promise<void> {
    const active = this.activeBlob;
    this.activeBlob = null;
    this.clearBuffer();
    this.completedChunks = [];
    if (active !== null) {
      await active.writer.abort(reason);
    }
  }

  private async startBase64SpillWithDecodedPrefix(first: DecodedBase64Prefix): Promise<void> {
    await this.startBlobSpill('base64-binary');
    const active = this.activeBlob!;
    if (first.aligned.length > 0) {
      active.textHasher?.updateUtf8(first.aligned);
      active.rawByteLength += first.decoded.byteLength;
      active.textByteLength += first.aligned.length;
      await active.writer.write(first.decoded);
    }
    active.b64Carry = first.carry;
    active.b64SawPadding = first.sawPadding;
  }

  private async maybeBeginInitialSpill(): Promise<void> {
    const prefix = this.bufferParts.length === 1 ? this.bufferParts[0]! : this.bufferParts.join('');
    const minBase64Chars = Math.max(4, this.thresholdBytes);

    if (prefix.length >= 5 && prefix.slice(0, 5).toLowerCase() === 'data:') {
      const comma = prefix.indexOf(',');
      if (comma === -1) {
        if (prefix.length < MAX_INLINE_DATA_URL_HEADER_CHARS) {
          this.bufferParts = [prefix];
          this.bufferSingleDetached = false;
          return;
        }
      } else if (comma + 1 <= MAX_INLINE_DATA_URL_HEADER_CHARS) {
        const dataUrl = matchInlineDataUrlPrefix(prefix);
        if (dataUrl !== null) {
          const decodedRest = tryDecodeCanonicalBase64Prefix(dataUrl.rest);
          if (dataUrl.rest.length < minBase64Chars) {
            if (decodedRest !== null) {
              this.bufferParts = [prefix];
              this.bufferSingleDetached = false;
              return;
            }
          } else {
            this.clearBuffer();
            this.pushInlineChunk(dataUrl.header);
            if (decodedRest !== null) {
              await this.startBase64SpillWithDecodedPrefix(decodedRest);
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
    if (prefix.length >= minBase64Chars) {
      const decodedPrefix = tryDecodeCanonicalBase64Prefix(prefix);
      if (decodedPrefix !== null) {
        await this.startBase64SpillWithDecodedPrefix(decodedPrefix);
        return;
      }
    }

    await this.startUtf8SpillWithOptionalPrefix(prefix);
  }

  private async beginUtf8TailSpill(): Promise<void> {
    const text = this.takeBufferedText();
    await this.startBlobSpill('utf8');
    await this.writeUtf8Chunk(text);
  }

  private async startUtf8SpillWithOptionalPrefix(text: string): Promise<void> {
    // Keep the URL prefix inline so downstream data-URL and URL-scheme checks
    // run in O(1) without reading the spilled UTF-8 blob.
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
    const fileKey = await this.options.allocateFileKey(encoding);
    this.activeBlob = {
      encoding,
      writer: openFileStoreWriteStream(this.options.fileStore, fileKey),
      textHasher: this.options.createTextHasher?.() ?? null,
      rawByteLength: 0,
      textByteLength: 0,
      jsonEscapedByteLength: 0,
      b64Carry: '',
      b64SawPadding: false,
      utf8PendingParts: [],
      utf8PendingChars: 0,
    };
    this.mode = encoding === 'base64-binary' ? 'base64' : 'utf8';
  }

  private async closeActiveBlob(): Promise<void> {
    const active = this.activeBlob!;
    if (active.encoding === 'utf8' && active.utf8PendingChars > 0) {
      await this.flushPendingUtf8(active);
    }
    this.activeBlob = null;
    await active.writer.finish();
    const textHash = active.textHasher?.digest();
    const blob: ExternalBlobRef = {
      fileKey: active.writer.fileKey,
      encoding: active.encoding,
      rawByteLength: active.rawByteLength,
      textByteLength: active.textByteLength,
      jsonEscapedByteLength: active.encoding === 'base64-binary'
        ? active.textByteLength
        : active.jsonEscapedByteLength,
      ...(textHash === undefined ? {} : { textHash }),
    };
    this.completedChunks.push({ kind: 'blob', blob });
  }

  private async emitUtf8TextToBlob(active: ActiveSpillBlob, text: string): Promise<void> {
    for (let offset = 0; offset < text.length;) {
      const end = sliceEndOutsideSurrogatePair(text, offset, SPILL_WRITE_SLICE_CHARS);
      const slice = offset === 0 && end === text.length ? text : text.slice(offset, end);
      offset = end;
      const bytes = textEncoder.encode(slice);
      active.textHasher?.updateBytes(bytes);
      active.rawByteLength += bytes.byteLength;
      active.textByteLength += bytes.byteLength;
      active.jsonEscapedByteLength += NEEDS_JSON_ESCAPE_PATTERN.test(slice)
        ? jsonEscapedUtf8ByteLength(bytes)
        : bytes.byteLength;
      await active.writer.write(bytes);
    }
  }

  private async flushPendingUtf8(active: ActiveSpillBlob): Promise<void> {
    const parts = active.utf8PendingParts;
    active.utf8PendingParts = [];
    active.utf8PendingChars = 0;
    if (parts.length === 0) return;
    const text = parts.length === 1 ? parts[0]! : parts.join('');
    await this.emitUtf8TextToBlob(active, text);
  }

  private async writeUtf8Chunk(text: string): Promise<void> {
    const active = this.activeBlob!;
    if (active.utf8PendingChars === 0 && text.length >= UTF8_COALESCE_CHARS) {
      await this.emitUtf8TextToBlob(active, text);
      return;
    }
    active.utf8PendingParts.push(text);
    active.utf8PendingChars += text.length;
    if (active.utf8PendingChars >= UTF8_COALESCE_CHARS) {
      await this.flushPendingUtf8(active);
    }
  }

  private async closeBase64AndResumeUtf8(remainder: string): Promise<void> {
    await this.closeActiveBlob();
    this.mode = 'buffering-utf8';
    await this.pushText(remainder);
  }

  private async writeBase64Chunk(text: string): Promise<void> {
    const active = this.activeBlob!;
    if (active.b64SawPadding) {
      await this.closeBase64AndResumeUtf8(text);
      return;
    }

    const combined = active.b64Carry.length > 0 ? active.b64Carry + text : text;
    active.b64Carry = '';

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
      active.textHasher?.updateUtf8(segment);
      active.rawByteLength += decoded.byteLength;
      active.textByteLength += segment.length;
      await active.writer.write(decoded);
      offset += sliceLen;

      if (segment.charCodeAt(segment.length - 1) === 0x3d) {
        active.b64SawPadding = true;
        if (offset < combined.length) {
          await this.closeBase64AndResumeUtf8(combined.slice(offset));
        }
        return;
      }
    }

    const rem = offset < combined.length ? combined.slice(offset) : '';
    if (rem.length === 0) return;
    if (!isValidShortBase64Carry(rem)) {
      await this.closeBase64AndResumeUtf8(rem);
      return;
    }
    active.b64Carry = rem;
  }
}

type ContainerFrame =
  | {
    readonly kind: 'object';
    readonly value: Record<string, unknown>;
    currentKey: string;
    readonly schema: JsonSpillSchema | undefined;
  }
  | {
    readonly kind: 'array';
    readonly value: unknown[];
    readonly itemSchema: JsonSpillSchema | undefined;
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

const isAcceptingNumberState = (state: NumberState): boolean =>
  state === 'int-zero' || state === 'int-digits' || state === 'frac-digits' || state === 'exp-digits';

const pushDecodedToSpiller = async (
  spiller: StringValueSpiller,
  decoded: string,
  detached: boolean,
): Promise<void> => {
  if (decoded.length === 0) return;
  if (decoded.isWellFormed()) {
    await spiller.pushText(decoded, detached);
    return;
  }
  let runStart = 0;
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < decoded.length) {
        const next = decoded.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          continue;
        }
      }
      if (i > runStart) await spiller.pushText(decoded.slice(runStart, i));
      await spiller.pushLoneSurrogate(decoded[i]!);
      runStart = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > runStart) await spiller.pushText(decoded.slice(runStart, i));
      await spiller.pushLoneSurrogate(decoded[i]!);
      runStart = i + 1;
    }
  }
  if (runStart < decoded.length) {
    await spiller.pushText(decoded.slice(runStart));
  }
};

export const createJsonSpillStreamParser = (
  options: JsonSpillStreamParserOptions,
): JsonSpillStreamParser => {
  const thresholdBytes = options.thresholdBytes ?? DEFAULT_JSON_SPILL_THRESHOLD_BYTES;
  // Preserve leading UTF-8 BOM (`0xEF 0xBB 0xBF`) so it is rejected per RFC 8259 §8.1.
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  const containers: ContainerFrame[] = [];
  let rootValue: unknown = undefined;

  let tokenMode: 'structural' | 'string' | 'number' | 'literal' = 'structural';
  let structuralState: StructuralState = 'value';

  let stringRole: 'key' | 'value' = 'value';
  let stringRawCarry = '';
  let inlineParts: string[] = [];
  let inlineSingleDetached = false;
  let activeSpiller: StringValueSpiller | null = null;

  let numberState: NumberState = 'int-zero';
  let numberBuffer = '';

  let literalTarget = '';
  let literalIndex = 0;
  let literalValue: boolean | null = null;

  const abort = async (reason?: unknown): Promise<void> => {
    stringRawCarry = '';
    inlineParts = [];
    inlineSingleDetached = false;
    const spiller = activeSpiller;
    activeSpiller = null;
    if (spiller !== null) {
      await spiller.abort(reason);
    }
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

  const currentValueSpillSchema = (): JsonSpillSchema | undefined => {
    if (containers.length === 0) return options.spillSchema;
    const parent = containers[containers.length - 1]!;
    return parent.kind === 'object'
      ? spillSchemaForObjectField(parent.schema, parent.currentKey)
      : parent.itemSchema;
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
    stringRawCarry = '';
    inlineParts = [];
    inlineSingleDetached = false;
    activeSpiller = role === 'value' && canSpillStringAtSchema(currentValueSpillSchema())
      ? new StringValueSpiller(thresholdBytes, options)
      : null;
  };

  const appendInlineStringText = (text: string, detached: boolean): void => {
    if (text.length === 0) return;
    if (inlineParts.length === 0) {
      inlineSingleDetached = detached;
    } else {
      inlineSingleDetached = false;
    }
    inlineParts.push(text);
  };

  const finishString = async (): Promise<void> => {
    if (stringRole === 'key') {
      const key = joinDetachedParts(inlineParts, inlineSingleDetached);
      inlineParts = [];
      inlineSingleDetached = false;
      tokenMode = 'structural';
      const frame = containers[containers.length - 1]!;
      if (frame.kind !== 'object') {
        throw new Error('Invariant violation: unexpected object key outside object');
      }
      frame.currentKey = key;
      structuralState = 'object-colon';
      return;
    }

    let value: TextValue;
    if (activeSpiller !== null) {
      value = await activeSpiller.finish();
      activeSpiller = null;
    } else {
      value = joinDetachedParts(inlineParts, inlineSingleDetached);
      inlineParts = [];
      inlineSingleDetached = false;
    }
    tokenMode = 'structural';
    completeValue(value);
  };

  const finishNumber = (tail = ''): void => {
    const source = tail.length > 0 ? numberBuffer + tail : numberBuffer;
    numberBuffer = '';
    tokenMode = 'structural';
    completeValue(parseJsonNumberToken(detachString(source)));
  };

  const processStringChunk = async (chunk: string, startPos: number): Promise<number> => {
    const carryLen = stringRawCarry.length;
    const work = carryLen > 0 ? stringRawCarry + chunk.slice(startPos) : chunk;
    const workStart = carryLen > 0 ? 0 : startPos;
    stringRawCarry = '';

    const endQuote = findClosingQuote(work, workStart);
    if (endQuote !== -1) {
      if (endQuote > workStart) {
        const hasEnclosingQuotes = carryLen === 0 && startPos > 0 && chunk.charCodeAt(startPos - 1) === 0x22;
        const { text, detached } = decodeRawJsonStringSlice(work, workStart, endQuote, hasEnclosingQuotes);
        if (activeSpiller !== null) {
          await pushDecodedToSpiller(activeSpiller, text, detached);
        } else {
          appendInlineStringText(text, detached);
        }
      }
      await finishString();
      return carryLen > 0 ? startPos + (endQuote - carryLen) + 1 : endQuote + 1;
    }

    const cut = safeStringChunkCut(work, workStart);
    if (cut > workStart) {
      const { text, detached } = decodeRawJsonStringSlice(work, workStart, cut, false);
      if (activeSpiller !== null) {
        await pushDecodedToSpiller(activeSpiller, text, detached);
      } else {
        appendInlineStringText(text, detached);
      }
    }
    if (cut < work.length) {
      stringRawCarry = work.slice(cut);
    }
    return chunk.length;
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

    numberBuffer += chunk.slice(startPos, pos);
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
        schema: currentValueSpillSchema(),
      });
      structuralState = 'object-first';
      return;
    }
    if (code === 0x5b) {
      containers.push({
        kind: 'array',
        value: [],
        itemSchema: spillSchemaForArrayItem(currentValueSpillSchema()),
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
        return rootValue;
      } catch (error) {
        await abort(error);
        throw error;
      }
    },

    abort,
  };
};

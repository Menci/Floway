// Streaming RFC 8259 JSON parser with live string spilling into `FileStore`.
// Preserves exact raw JSON numbers (`JSON.rawJSON` parity with
// `parseJSONWithRawNumbers`), validates fatal UTF-8 and strict JSON grammar,
// and streams large (>= 32 KiB) eligible string leaves directly to
// `FileStore.putStream` as `LazyText` with precomputed SHA-256 and
// `jsonEscapedPolyHash` digests.
// https://www.rfc-editor.org/rfc/rfc8259

import {
  BLOB_SPILL_THRESHOLD_BYTES,
  createStreamingSha256,
  OPENAI_RESPONSES_NON_SPILLED_KEYS,
  type StreamingSha256,
} from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';
import {
  createPolyHasher,
  type PolyHasher,
  type PolyHashKey,
} from '@floway-dev/poly-hash';
import {
  createLazyText,
  decodeCanonicalBase64,
  encodeBase64,
  matchInlineDataUrlPrefix,
  writeJsonStringContent,
  type ExternalBlobEncoding,
  type ExternalBlobRef,
  type LazyTextChunk,
  type TextValue,
} from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

// Upper bound on buffered inline `data:<mime>;base64,` headers before falling
// back to plain UTF-8 spilling so malformed headerless `data:` strings cannot
// hold unbounded memory.
const MAX_INLINE_DATA_URL_HEADER_CHARS = 4 * 1024;
const JSON_STRING_SPECIAL = /["\\\u0000-\u001f]/g;

const jsonWithRawNumbers = JSON as typeof JSON & {
  rawJSON: (text: string) => { readonly rawJSON: string };
};

const numberTokenNeedsRaw = (source: string, value: number): boolean =>
  value === 0 ? source !== '0' : (!Number.isFinite(value) || String(value) !== source);

const parseNumberToken = (source: string): number | { readonly rawJSON: string } => {
  const value = Number(source);
  return numberTokenNeedsRaw(source, value) ? jsonWithRawNumbers.rawJSON(source) : value;
};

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

// Returns true iff `value` is a valid prefix of some canonical Base64 string
// (standard alphabet, no whitespace, `=` only in final quantum positions 2/3,
// and zero trailing bits if a padded tail has already been observed).
const isValidCanonicalBase64Prefix = (value: string): boolean => {
  const len = value.length;
  if (len === 0) return false;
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

const isValidCanonicalBase64Carry = (carry: string): boolean => {
  const len = carry.length;
  if (len === 0) return true;
  if (!isBase64DataChar(carry.charCodeAt(0))) return false;
  if (len >= 2 && !isBase64DataChar(carry.charCodeAt(1))) return false;
  if (len === 3) {
    const c2 = carry.charCodeAt(2);
    if (c2 === 0x3d) return decodeCanonicalBase64(`${carry}=`) !== null;
    return isBase64DataChar(c2);
  }
  return true;
};

export type JsonStreamParseErrorCode = 'empty' | 'invalid_utf8' | 'invalid_json';

export class JsonStreamParseError extends Error {
  readonly code: JsonStreamParseErrorCode;

  constructor(code: JsonStreamParseErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'JsonStreamParseError';
    this.code = code;
  }
}

export interface JsonSpillStreamOptions {
  readonly fileStore: FileStore;
  readonly polyHashKey: PolyHashKey;
  readonly allocateStagedKey: (encoding: ExternalBlobEncoding) => Promise<string>;
  readonly discardStagedKey: (fileKey: string) => Promise<void>;
  readonly thresholdBytes?: number;
  readonly nonSpilledKeys?: ReadonlySet<string>;
  readonly allowedRootKeys?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
}

export interface JsonStreamParserSession {
  feed(chunk: Uint8Array): Promise<void>;
  finish(): Promise<unknown>;
  abort(reason?: unknown): Promise<void>;
}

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
  let putError: { readonly value: unknown } | null = null;
  let closed = false;

  const putPromise = fileStore.putStream(fileKey, readable).catch(error => {
    putError = { value: error };
    // Unblock any pending `writer.write()` if a FileStore rejected before
    // reading or cancelling `readable`.
    void writer.abort(error).catch(() => {});
    throw error;
  });
  void putPromise.catch(() => {});

  return {
    fileKey,
    async write(chunk: Uint8Array): Promise<void> {
      if (chunk.byteLength === 0) return;
      try {
        await writer.write(chunk);
      } catch (error) {
        throw putError !== null ? putError.value : error;
      }
    },
    async finish(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        try {
          await writer.close();
        } catch (error) {
          throw putError !== null ? putError.value : error;
        }
        await putPromise;
      } finally {
        writer.releaseLock();
      }
    },
    async abort(reason?: unknown): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await writer.abort(reason).catch(() => {});
        await putPromise.catch(() => {});
      } finally {
        writer.releaseLock();
      }
    },
  };
};

class StringValueSpiller {
  private mode: 'buffering' | 'inline' | 'utf8' | 'base64' = 'buffering';
  private chunks: string[] = [];
  private charCount = 0;
  private exactCounting = false;
  private bufferedUtf8Bytes = 0;

  private writer: SpillStreamWriter | null = null;
  private sha256Hasher: StreamingSha256 | null = null;
  private polyHasher: PolyHasher | null = null;
  private rawByteLength = 0;
  private textByteLength = 0;
  private inlineHeader = '';
  private b64Carry = '';
  private b64SawPadding = false;

  constructor(
    private readonly eligible: boolean,
    private readonly thresholdBytes: number,
    private readonly options: JsonSpillStreamOptions,
  ) {
    if (!eligible) this.mode = 'inline';
  }

  async push(text: string, isLoneSurrogate: boolean): Promise<void> {
    if (text.length === 0) return;

    if (this.mode === 'inline') {
      this.chunks.push(text);
      return;
    }

    if (this.mode === 'buffering') {
      if (isLoneSurrogate) {
        this.mode = 'inline';
        this.chunks.push(text);
        return;
      }

      this.chunks.push(text);
      this.charCount += text.length;
      if (this.exactCounting) {
        this.bufferedUtf8Bytes += utf8ByteLengthOfWellFormed(text);
      } else if (this.charCount * 3 >= this.thresholdBytes) {
        this.exactCounting = true;
        let bytes = 0;
        for (const part of this.chunks) bytes += utf8ByteLengthOfWellFormed(part);
        this.bufferedUtf8Bytes = bytes;
      }

      if (this.exactCounting && this.bufferedUtf8Bytes >= this.thresholdBytes) {
        await this.maybeBeginSpill();
      }
      return;
    }

    if (this.mode === 'utf8') {
      if (isLoneSurrogate) {
        await this.fallbackUtf8ToInline(text);
        return;
      }
      await this.writeUtf8Chunk(text);
      return;
    }

    // `mode === 'base64'`
    if (isLoneSurrogate) {
      await this.fallbackBase64ToInline(text);
      return;
    }
    await this.writeBase64Chunk(text);
  }

  async finish(): Promise<TextValue> {
    if (this.mode === 'inline') {
      const result = this.chunks.length <= 1 ? (this.chunks[0] ?? '') : this.chunks.join('');
      this.chunks = [];
      return result;
    }

    if (this.mode === 'buffering') {
      const full = this.chunks.length <= 1 ? (this.chunks[0] ?? '') : this.chunks.join('');
      this.chunks = [];
      if (!this.exactCounting || this.bufferedUtf8Bytes < this.thresholdBytes) {
        return full;
      }
      // Buffered past threshold only while waiting on a short `data:` header
      // whose base64 payload ended below `thresholdBytes`; spill full text as UTF-8.
      await this.startUtf8Spill();
      await this.writeUtf8Chunk(full);
      return await this.finishUtf8Spill();
    }

    if (this.mode === 'utf8') {
      return await this.finishUtf8Spill();
    }

    // `mode === 'base64'`
    if (this.b64Carry.length > 0) {
      const trailing = this.b64Carry;
      this.b64Carry = '';
      await this.fallbackBase64ToUtf8(trailing);
      return await this.finishUtf8Spill();
    }

    return await this.finishBase64Spill();
  }

  async abort(reason?: unknown): Promise<void> {
    const active = this.writer;
    this.writer = null;
    this.chunks = [];
    if (active !== null) {
      await active.abort(reason);
    }
  }

  private async maybeBeginSpill(): Promise<void> {
    const prefix = this.chunks.length === 1 ? this.chunks[0]! : this.chunks.join('');

    if (prefix.length >= 5 && prefix.slice(0, 5).toLowerCase() === 'data:') {
      const comma = prefix.indexOf(',');
      if (comma === -1) {
        if (prefix.length < MAX_INLINE_DATA_URL_HEADER_CHARS) {
          this.chunks = [prefix];
          return;
        }
      } else if (comma + 1 <= MAX_INLINE_DATA_URL_HEADER_CHARS) {
        const dataUrl = matchInlineDataUrlPrefix(prefix);
        if (dataUrl !== null && typeof dataUrl.rest === 'string') {
          if (dataUrl.rest.length < this.thresholdBytes) {
            if (dataUrl.rest.length === 0 || isValidCanonicalBase64Prefix(dataUrl.rest)) {
              this.chunks = [prefix];
              return;
            }
          } else {
            this.chunks = [];
            if (isValidCanonicalBase64Prefix(dataUrl.rest)) {
              await this.startBase64Spill(dataUrl.header);
              await this.writeBase64Chunk(dataUrl.rest);
            } else {
              await this.startUtf8Spill();
              await this.writeUtf8Chunk(prefix);
            }
            return;
          }
        }
      }
    }

    this.chunks = [];
    if (prefix.length >= this.thresholdBytes && isValidCanonicalBase64Prefix(prefix)) {
      await this.startBase64Spill('');
      await this.writeBase64Chunk(prefix);
      return;
    }

    await this.startUtf8Spill();
    await this.writeUtf8Chunk(prefix);
  }

  private async startUtf8Spill(): Promise<void> {
    const fileKey = await this.options.allocateStagedKey('utf8');
    this.writer = openSpillStreamWriter(this.options.fileStore, fileKey);
    this.sha256Hasher = createStreamingSha256();
    this.polyHasher = createPolyHasher(this.options.polyHashKey);
    this.rawByteLength = 0;
    this.textByteLength = 0;
    this.inlineHeader = '';
    this.mode = 'utf8';
  }

  private async startBase64Spill(inlineHeader: string): Promise<void> {
    const fileKey = await this.options.allocateStagedKey('base64-binary');
    this.writer = openSpillStreamWriter(this.options.fileStore, fileKey);
    this.sha256Hasher = createStreamingSha256();
    this.polyHasher = createPolyHasher(this.options.polyHashKey);
    this.rawByteLength = 0;
    this.textByteLength = 0;
    this.inlineHeader = inlineHeader;
    this.b64Carry = '';
    this.b64SawPadding = false;
    this.mode = 'base64';
  }

  private async writeUtf8Chunk(text: string): Promise<void> {
    if (text.length === 0) return;
    const bytes = textEncoder.encode(text);
    this.sha256Hasher!.update(bytes);
    this.rawByteLength += bytes.byteLength;
    writeJsonStringContent(text, part => {
      this.polyHasher!.updateUtf8String(part);
    });
    await this.writer!.write(bytes);
  }

  private async writeBase64Chunk(text: string): Promise<void> {
    if (text.length === 0) return;
    if (this.b64SawPadding) {
      await this.fallbackBase64ToUtf8(text);
      return;
    }

    const combined = this.b64Carry.length === 0 ? text : this.b64Carry + text;
    const fullLen = combined.length & ~3;
    const newCarry = fullLen === combined.length ? '' : combined.slice(fullLen);

    if (fullLen > 0) {
      const fullSlice = fullLen === combined.length ? combined : combined.slice(0, fullLen);
      const endsWithPad = fullSlice.charCodeAt(fullSlice.length - 1) === 0x3d;
      if (endsWithPad && newCarry.length > 0) {
        this.b64Carry = '';
        await this.fallbackBase64ToUtf8(combined);
        return;
      }
      const decoded = decodeCanonicalBase64(fullSlice);
      if (decoded === null) {
        this.b64Carry = '';
        await this.fallbackBase64ToUtf8(combined);
        return;
      }
      this.sha256Hasher!.update(decoded);
      this.polyHasher!.updateUtf8String(fullSlice);
      this.rawByteLength += decoded.byteLength;
      this.textByteLength += fullSlice.length;
      if (endsWithPad) this.b64SawPadding = true;
      await this.writer!.write(decoded);
    }

    if (newCarry.length > 0 && !isValidCanonicalBase64Carry(newCarry)) {
      this.b64Carry = '';
      await this.fallbackBase64ToUtf8(newCarry);
      return;
    }
    this.b64Carry = newCarry;
  }

  private async finishUtf8Spill(): Promise<TextValue> {
    const active = this.writer!;
    this.writer = null;
    await active.finish();
    const polyDigest = this.polyHasher!.digest();
    const blob: ExternalBlobRef = {
      fileKey: active.fileKey,
      encoding: 'utf8',
      rawByteLength: this.rawByteLength,
      textByteLength: this.rawByteLength,
      jsonEscapedByteLength: polyDigest.byteLength,
      sha256: this.sha256Hasher!.digestHex(),
      jsonEscapedPolyHash: polyDigest,
    };
    return createLazyText([{ kind: 'blob', blob }]);
  }

  private async finishBase64Spill(): Promise<TextValue> {
    const active = this.writer!;
    this.writer = null;
    await active.finish();
    const polyDigest = this.polyHasher!.digest();
    const blob: ExternalBlobRef = {
      fileKey: active.fileKey,
      encoding: 'base64-binary',
      rawByteLength: this.rawByteLength,
      textByteLength: this.textByteLength,
      jsonEscapedByteLength: this.textByteLength,
      sha256: this.sha256Hasher!.digestHex(),
      jsonEscapedPolyHash: polyDigest,
    };
    const chunks: LazyTextChunk[] = this.inlineHeader.length > 0
      ? [{ kind: 'inline', text: this.inlineHeader }, { kind: 'blob', blob }]
      : [{ kind: 'blob', blob }];
    return createLazyText(chunks);
  }

  private async fallbackBase64ToUtf8(trailingText: string): Promise<void> {
    const oldWriter = this.writer!;
    const oldKey = oldWriter.fileKey;
    const header = this.inlineHeader;
    const expectedRawBytes = this.rawByteLength;
    this.writer = null;
    await oldWriter.finish();

    await this.startUtf8Spill();
    if (header.length > 0) {
      await this.writeUtf8Chunk(header);
    }

    // Stream decoded prefix bytes back in 3-byte multiples so canonical Base64
    // re-encodes bit-for-bit identically without buffering multi-MB prefixes.
    const oldStream = await this.options.fileStore.getStream(oldKey);
    if (oldStream === null) {
      throw new Error(`Tentative base64 spill blob missing during UTF-8 fallback: ${oldKey}`);
    }
    const reader = oldStream.getReader();
    let rem = new Uint8Array(0);
    let readBytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.byteLength === 0) continue;
        readBytes += value.byteLength;
        let buf: Uint8Array;
        if (rem.byteLength > 0) {
          buf = new Uint8Array(rem.byteLength + value.byteLength);
          buf.set(rem, 0);
          buf.set(value, rem.byteLength);
        } else {
          buf = value;
        }
        const fullTriples = buf.byteLength - (buf.byteLength % 3);
        if (fullTriples > 0) {
          await this.writeUtf8Chunk(encodeBase64(buf.subarray(0, fullTriples)));
        }
        rem = fullTriples < buf.byteLength ? buf.slice(fullTriples) : new Uint8Array(0);
      }
      if (rem.byteLength > 0) {
        await this.writeUtf8Chunk(encodeBase64(rem));
      }
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }

    if (readBytes !== expectedRawBytes) {
      throw new Error(
        `Tentative base64 spill size mismatch during UTF-8 fallback for ${oldKey}: expected ${expectedRawBytes}, got ${readBytes}`,
      );
    }

    await this.options.discardStagedKey(oldKey);
    if (trailingText.length > 0) {
      await this.writeUtf8Chunk(trailingText);
    }
  }

  private async fallbackUtf8ToInline(trailingText: string): Promise<void> {
    const oldWriter = this.writer!;
    const oldKey = oldWriter.fileKey;
    this.writer = null;
    await oldWriter.finish();

    const prefixBytes = await this.options.fileStore.get(oldKey);
    if (prefixBytes === null) {
      throw new Error(`Spilled UTF-8 blob missing during lone-surrogate inline fallback: ${oldKey}`);
    }
    await this.options.discardStagedKey(oldKey);

    this.chunks = [fatalUtf8Decoder.decode(prefixBytes), trailingText];
    this.mode = 'inline';
  }

  private async fallbackBase64ToInline(trailingText: string): Promise<void> {
    const oldWriter = this.writer!;
    const oldKey = oldWriter.fileKey;
    const header = this.inlineHeader;
    const carry = this.b64Carry;
    this.b64Carry = '';
    this.writer = null;
    await oldWriter.finish();

    const prefixBytes = await this.options.fileStore.get(oldKey);
    if (prefixBytes === null) {
      throw new Error(`Tentative base64 blob missing during lone-surrogate inline fallback: ${oldKey}`);
    }
    await this.options.discardStagedKey(oldKey);

    this.chunks = [header, encodeBase64(prefixBytes), carry, trailingText];
    this.mode = 'inline';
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
  options: JsonSpillStreamOptions,
): JsonStreamParserSession => {
  const thresholdBytes = options.thresholdBytes ?? BLOB_SPILL_THRESHOLD_BYTES;
  const nonSpilledKeys = options.nonSpilledKeys ?? OPENAI_RESPONSES_NON_SPILLED_KEYS;
  const allowedRootKeys = options.allowedRootKeys;
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

  const containers: ContainerFrame[] = [];
  let rootSet = false;
  let rootValue: unknown = undefined;
  let totalBytes = 0;

  let tokenMode: 'structural' | 'string' | 'number' | 'literal' = 'structural';
  let structuralState: StructuralState = 'value';

  // String parsing state
  let stringRole: 'key' | 'value' = 'value';
  let stringSubState: StringSubState = 'normal';
  let unicodeHexCount = 0;
  let unicodeHexValue = 0;
  let pendingHighSurrogate: number | null = null;
  let activeSpiller: StringValueSpiller | null = null;

  // Number parsing state
  let numberState: NumberState = 'int-zero';
  let numberBuffer = '';

  // Literal (`true`, `false`, `null`) parsing state
  let literalTarget = '';
  let literalIndex = 0;
  let literalValue: boolean | null = null;

  const checkAborted = (): void => {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
  };

  const invalidJson: (message: string) => never = message => {
    throw new JsonStreamParseError('invalid_json', message);
  };

  const isCurrentValueSpillEligible = (): boolean => {
    if (containers.length === 0) {
      return allowedRootKeys === undefined;
    }
    if (allowedRootKeys !== undefined) {
      const root = containers[0]!;
      if (root.kind !== 'object' || !allowedRootKeys.has(root.currentKey)) return false;
    }
    const parent = containers[containers.length - 1]!;
    if (parent.ancestorNonSpilled) return false;
    if (parent.kind === 'object' && nonSpilledKeys.has(parent.currentKey)) return false;
    return true;
  };

  const childAncestorNonSpilled = (): boolean => {
    if (containers.length === 0) return false;
    const parent = containers[containers.length - 1]!;
    if (parent.ancestorNonSpilled) return true;
    return parent.kind === 'object' && nonSpilledKeys.has(parent.currentKey);
  };

  const completeValue = (value: unknown): void => {
    if (containers.length === 0) {
      rootValue = value;
      rootSet = true;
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
      role === 'value' && isCurrentValueSpillEligible(),
      thresholdBytes,
      options,
    );
  };

  const flushPendingHighSurrogate = async (): Promise<void> => {
    if (pendingHighSurrogate === null) return;
    const lone = String.fromCharCode(pendingHighSurrogate);
    pendingHighSurrogate = null;
    await activeSpiller!.push(lone, true);
  };

  const finishString = async (): Promise<void> => {
    await flushPendingHighSurrogate();
    const spiller = activeSpiller!;
    activeSpiller = null;
    const value = await spiller.finish();
    tokenMode = 'structural';
    if (stringRole === 'key') {
      const frame = containers[containers.length - 1]!;
      if (frame.kind !== 'object') invalidJson('Unexpected object key outside object');
      frame.currentKey = value as string;
      structuralState = 'object-colon';
    } else {
      completeValue(value);
    }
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
          await activeSpiller!.push(slice, false);
          return len;
        }
        const hit = match.index;
        if (hit > pos) {
          await flushPendingHighSurrogate();
          await activeSpiller!.push(chunk.slice(pos, hit), false);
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
        await flushPendingHighSurrogate();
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
          return pos;
        }
        await activeSpiller!.push(escaped, false);
        stringSubState = 'normal';
        continue;
      }

      // `stringSubState === 'unicode'`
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
            await activeSpiller!.push(pair, false);
          } else {
            await activeSpiller!.push(String.fromCharCode(unit), true);
          }
        } else {
          await flushPendingHighSurrogate();
          await activeSpiller!.push(String.fromCharCode(unit), false);
        }
      }
    }

    return pos;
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
          invalidJson('Invalid number after minus sign');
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
          numberBuffer += chunk.slice(startPos, pos);
          const source = numberBuffer;
          numberBuffer = '';
          tokenMode = 'structural';
          completeValue(parseNumberToken(source));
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
          numberBuffer += chunk.slice(startPos, pos);
          const source = numberBuffer;
          numberBuffer = '';
          tokenMode = 'structural';
          completeValue(parseNumberToken(source));
          return pos;
        }
        break;
      case 'frac-start':
        if (isDigit(code)) {
          numberState = 'frac-digits';
          pos += 1;
        } else {
          invalidJson('Expected digit after decimal point in JSON number');
        }
        break;
      case 'frac-digits':
        if (isDigit(code)) {
          pos += 1;
        } else if (code === 0x65 || code === 0x45) {
          numberState = 'exp-sign';
          pos += 1;
        } else {
          numberBuffer += chunk.slice(startPos, pos);
          const source = numberBuffer;
          numberBuffer = '';
          tokenMode = 'structural';
          completeValue(parseNumberToken(source));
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
          numberBuffer += chunk.slice(startPos, pos);
          const source = numberBuffer;
          numberBuffer = '';
          tokenMode = 'structural';
          completeValue(parseNumberToken(source));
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
        ancestorNonSpilled: childAncestorNonSpilled(),
      });
      structuralState = 'object-first';
      return;
    }
    if (code === 0x5b) {
      containers.push({
        kind: 'array',
        value: [],
        ancestorNonSpilled: childAncestorNonSpilled(),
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

      // Skip RFC 8259 whitespace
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

  const abort = async (reason?: unknown): Promise<void> => {
    const spiller = activeSpiller;
    activeSpiller = null;
    if (spiller !== null) {
      await spiller.abort(reason);
    }
  };

  return {
    async feed(chunk: Uint8Array): Promise<void> {
      checkAborted();
      if (chunk.byteLength === 0) return;
      totalBytes += chunk.byteLength;
      let decoded: string;
      try {
        decoded = utf8Decoder.decode(chunk, { stream: true });
      } catch (cause) {
        await abort(cause);
        throw new JsonStreamParseError('invalid_utf8', 'Invalid UTF-8 byte sequence in JSON stream', { cause });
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
      checkAborted();
      if (totalBytes === 0) {
        throw new JsonStreamParseError('empty', 'Empty JSON stream');
      }
      let tail: string;
      try {
        tail = utf8Decoder.decode();
      } catch (cause) {
        await abort(cause);
        throw new JsonStreamParseError('invalid_utf8', 'Incomplete UTF-8 byte sequence at end of JSON stream', { cause });
      }
      try {
        if (tail.length > 0) {
          await processText(tail);
        }
        if (tokenMode === 'number') {
          if (!isAcceptingNumberState(numberState)) {
            invalidJson('Incomplete JSON number at end of input');
          }
          const source = numberBuffer;
          numberBuffer = '';
          tokenMode = 'structural';
          completeValue(parseNumberToken(source));
        }
        if (tokenMode !== 'structural' || structuralState !== 'eof' || !rootSet || containers.length !== 0) {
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

export const parseJsonStreamWithSpill = async (
  stream: ReadableStream<Uint8Array>,
  options: JsonSpillStreamOptions,
): Promise<unknown> => {
  const parser = createJsonSpillStreamParser(options);
  const reader = stream.getReader();
  const signal = options.signal;
  const abortState: { cancel: Promise<void> | null } = { cancel: null };
  const onAbort = (): void => {
    abortState.cancel = reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal !== undefined) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  try {
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      const { value, done } = await reader.read();
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      if (done) break;
      await parser.feed(value);
    }
    return await parser.finish();
  } catch (error) {
    await parser.abort(error);
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (abortState.cancel !== null) await abortState.cancel;
    reader.releaseLock();
  }
};

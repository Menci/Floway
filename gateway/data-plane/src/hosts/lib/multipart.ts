// Streaming RFC 7578 / WHATWG multipart/form-data parser with optional
// external-blob offloading for large file and binary parts. Operates
// incrementally across arbitrary chunk boundaries so multi-megabyte uploads
// never buffer the full request body in memory.
// https://www.rfc-editor.org/rfc/rfc7578
// https://fetch.spec.whatwg.org/#body-mixin

import { INBOUND_OFFLOAD_LEAF_THRESHOLD_BYTES } from './inbound-offload.ts';
import { signalAbortReason } from '@floway-dev/http';
import {
  createLazyText,
  isLazyText,
  type ExternalBlobEncoding,
  type ExternalBlobRef,
} from '@floway-dev/json-shared';
import {
  openFileStoreWriteStream,
  type FileStore,
  type FileStoreWriteStream,
} from '@floway-dev/platform';
import {
  isTextualMediaType,
  type HttpMultipartPart,
  type LazyUploadedFile,
} from '@floway-dev/protocols/common';

const EMPTY_BYTES = new Uint8Array(0);
const MAX_PART_HEADER_BYTES = 64 * 1024;
const MAX_BOUNDARY_PADDING_BYTES = 1024;

const textEncoder = new TextEncoder();
const forgivingUtf8Decoder = new TextDecoder();

type BufferIndexOfView = {
  indexOf(needle: Uint8Array, byteOffset: number): number;
};

type BufferStatic = {
  from(buffer: ArrayBufferLike, byteOffset: number, length: number): BufferIndexOfView;
};

const nodeBufferCtor = (globalThis as { readonly Buffer?: BufferStatic }).Buffer;

const indexOfBytes = (haystack: Uint8Array, needle: Uint8Array, fromIndex: number): number => {
  if (needle.byteLength === 0 || fromIndex < 0 || fromIndex > haystack.byteLength - needle.byteLength) {
    return -1;
  }
  if (nodeBufferCtor !== undefined) {
    return nodeBufferCtor
      .from(haystack.buffer, haystack.byteOffset, haystack.byteLength)
      .indexOf(needle, fromIndex);
  }
  const first = needle[0]!;
  const needleLen = needle.byteLength;
  const limit = haystack.byteLength - needleLen;
  let pos = fromIndex;
  while (pos <= limit) {
    const found = haystack.indexOf(first, pos);
    if (found === -1 || found > limit) return -1;
    let matched = true;
    for (let j = 1; j < needleLen; j += 1) {
      if (haystack[found + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return found;
    pos = found + 1;
  }
  return -1;
};

export class MultipartParseError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'MultipartParseError';
  }
}

export interface MultipartOffloadOptions {
  readonly fileStore: FileStore;
  readonly allocateFileKey: (encoding: ExternalBlobEncoding) => string | Promise<string>;
  readonly thresholdBytes?: number;
}

export interface MultipartStreamParserOptions {
  readonly contentType: string;
  readonly offload?: MultipartOffloadOptions;
  readonly signal?: AbortSignal;
  // Detaches small inline byte slices so small parts never pin large network
  // chunks on the heap. Defaults to true; single-buffer callers set false to
  // retain zero-copy subarray views over an already-owned buffer.
  readonly detachInlineSlices?: boolean;
}

export interface MultipartStreamParser {
  feed(chunk: Uint8Array): Promise<void>;
  finish(): Promise<readonly HttpMultipartPart[]>;
  abort(reason?: unknown): Promise<void>;
}

export const extractMultipartBoundary = (contentType: string): string | null => {
  const match = /;\s*boundary=(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(contentType);
  if (match === null) return null;
  const raw = match[1] !== undefined
    ? match[1].replace(/\\(.)/g, '$1')
    : match[2];
  if (raw === undefined) return null;
  const trimmed = raw.trimEnd();
  return trimmed.length > 0 ? trimmed : null;
};

const decodeDispositionValue = (raw: string): string =>
  raw.replace(/%0D/gi, '\r').replace(/%0A/gi, '\n').replace(/%22/gi, '"');

// RFC 8187 §3.2.1 `ext-value = charset "'" [ language ] "'" value-chars`,
// restricted to UTF-8 matching RFC 8187 §3.2 and WHATWG/undici FormData.
// https://www.rfc-editor.org/rfc/rfc8187#section-3.2.1
const decodeRfc8187ExtValue = (raw: string): string | null => {
  const firstQuote = raw.indexOf("'");
  if (firstQuote === -1) return null;
  const secondQuote = raw.indexOf("'", firstQuote + 1);
  if (secondQuote === -1) return null;
  const charset = raw.slice(0, firstQuote).trim().toLowerCase();
  if (charset !== 'utf-8') return null;
  try {
    return decodeURIComponent(raw.slice(secondQuote + 1));
  } catch {
    return null;
  }
};

const parseContentDisposition = (
  value: string,
): { readonly name: string; readonly filename: string | undefined } | null => {
  const semi = value.indexOf(';');
  const dispositionType = (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase();
  if (dispositionType !== 'form-data' || semi === -1) return null;

  let name: string | undefined;
  let extName: string | undefined;
  let filename: string | undefined;
  let extFilename: string | undefined;
  let cursor = semi + 1;
  const len = value.length;

  while (cursor < len) {
    while (cursor < len && (value[cursor] === ' ' || value[cursor] === '\t' || value[cursor] === ';')) {
      cursor += 1;
    }
    if (cursor >= len) break;

    const eq = value.indexOf('=', cursor);
    if (eq === -1) break;
    const paramName = value.slice(cursor, eq).trim().toLowerCase();
    cursor = eq + 1;

    let rawValue: string;
    if (cursor < len && value[cursor] === '"') {
      cursor += 1;
      let out = '';
      let closed = false;
      while (cursor < len) {
        const ch = value[cursor]!;
        if (ch === '\\' && cursor + 1 < len) {
          out += value[cursor + 1]!;
          cursor += 2;
          continue;
        }
        if (ch === '"') {
          cursor += 1;
          closed = true;
          break;
        }
        out += ch;
        cursor += 1;
      }
      if (!closed) return null;
      rawValue = out;
    } else {
      const nextSemi = value.indexOf(';', cursor);
      const end = nextSemi === -1 ? len : nextSemi;
      rawValue = value.slice(cursor, end).trim();
      cursor = end;
    }

    if (paramName === 'name') {
      name = decodeDispositionValue(rawValue);
    } else if (paramName === 'filename') {
      filename = decodeDispositionValue(rawValue);
    } else if (paramName === 'name*') {
      const decoded = decodeRfc8187ExtValue(rawValue);
      if (decoded === null) return null;
      extName = decoded;
    } else if (paramName === 'filename*') {
      const decoded = decodeRfc8187ExtValue(rawValue);
      if (decoded === null) return null;
      extFilename = decoded;
    }
  }

  // RFC 6266 §4.3: extended parameters take precedence over regular ones.
  // https://www.rfc-editor.org/rfc/rfc6266#section-4.3
  const finalName = extName ?? name;
  if (finalName === undefined) return null;
  return { name: finalName, filename: extFilename ?? filename };
};

type BoundarySuffixMatch =
  | { readonly kind: 'closing'; readonly nextCursor: number }
  | { readonly kind: 'next-part'; readonly nextCursor: number }
  | { readonly kind: 'need-more' }
  | { readonly kind: 'not-boundary' };

const classifyBoundarySuffix = (buf: Uint8Array, after: number): BoundarySuffixMatch => {
  if (after >= buf.byteLength) return { kind: 'need-more' };
  if (buf[after] === 45) {
    if (after + 1 >= buf.byteLength) return { kind: 'need-more' };
    return buf[after + 1] === 45
      ? { kind: 'closing', nextCursor: after + 2 }
      : { kind: 'not-boundary' };
  }
  let p = after;
  while (p < buf.byteLength && (buf[p] === 32 || buf[p] === 9)) {
    p += 1;
    if (p - after > MAX_BOUNDARY_PADDING_BYTES) return { kind: 'not-boundary' };
  }
  if (p >= buf.byteLength) return { kind: 'need-more' };
  if (buf[p] === 10) return { kind: 'next-part', nextCursor: p + 1 };
  if (buf[p] === 13) {
    if (p + 1 >= buf.byteLength) return { kind: 'need-more' };
    return buf[p + 1] === 10
      ? { kind: 'next-part', nextCursor: p + 2 }
      : { kind: 'not-boundary' };
  }
  return { kind: 'not-boundary' };
};

const retainSlice = (slice: Uint8Array, detach: boolean): Uint8Array =>
  detach && slice.byteLength * 2 < slice.buffer.byteLength ? slice.slice() : slice;

const concatPartChunks = (
  chunks: readonly Uint8Array[],
  totalBytes: number,
  detach: boolean,
): Uint8Array => {
  if (totalBytes === 0) return EMPTY_BYTES;
  if (chunks.length === 1) return retainSlice(chunks[0]!, detach);
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const decodeUtf8Chunks = (chunks: readonly Uint8Array[]): string => {
  if (chunks.length === 0) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  if (chunks.length === 1) return decoder.decode(chunks[0]!);
  const parts: string[] = [];
  for (const chunk of chunks) {
    const piece = decoder.decode(chunk, { stream: true });
    if (piece.length > 0) parts.push(piece);
  }
  const tail = decoder.decode();
  if (tail.length > 0) parts.push(tail);
  return parts.join('');
};

const buildLazyUploadedFile = (
  uploadName: string,
  mediaType: string,
  fileKey: string,
  rawByteLength: number,
): LazyUploadedFile => {
  const textByteLength = rawByteLength === 0 ? 0 : Math.ceil(rawByteLength / 3) * 4;
  const blob: ExternalBlobRef = {
    fileKey,
    encoding: 'base64-binary',
    rawByteLength,
    textByteLength,
    jsonEscapedByteLength: textByteLength,
  };
  const lazyBase64 = createLazyText([{ kind: 'blob', blob }]);
  if (!isLazyText(lazyBase64)) {
    throw new Error(`Expected LazyText for offloaded multipart blob: ${fileKey}`);
  }
  return {
    name: uploadName,
    mediaType,
    lazyBase64,
    byteLength: rawByteLength,
  };
};

class PartAccumulator {
  private mode: 'candidate-text' | 'binary' | 'spilled';
  private utf8Validator: TextDecoder | null;
  private readonly uploadName: string;
  private readonly mediaType: string;
  private rawChunks: Uint8Array[] = [];
  private byteLength = 0;
  private activeWriter: FileStoreWriteStream | null = null;

  constructor(
    private readonly name: string,
    filename: string | undefined,
    private readonly contentType: string | undefined,
    private readonly offload: MultipartOffloadOptions | undefined,
    private readonly thresholdBytes: number,
    private readonly detachInlineSlices: boolean,
  ) {
    if (filename !== undefined) {
      this.mode = 'binary';
      this.utf8Validator = null;
      this.uploadName = filename;
      this.mediaType = contentType ?? 'text/plain';
    } else if (contentType !== undefined && !isTextualMediaType(contentType)) {
      this.mode = 'binary';
      this.utf8Validator = null;
      this.uploadName = '';
      this.mediaType = contentType;
    } else {
      this.mode = 'candidate-text';
      this.utf8Validator = new TextDecoder('utf-8', { fatal: true });
      this.uploadName = '';
      this.mediaType = contentType ?? 'application/octet-stream';
    }
  }

  private async beginSpill(trailingSlice?: Uint8Array): Promise<void> {
    const offload = this.offload!;
    const fileKey = await offload.allocateFileKey('base64-binary');
    const writer = openFileStoreWriteStream(offload.fileStore, fileKey);
    this.activeWriter = writer;
    this.mode = 'spilled';
    const buffered = this.rawChunks;
    this.rawChunks = [];
    for (const chunk of buffered) {
      await writer.write(chunk);
    }
    if (trailingSlice !== undefined && trailingSlice.byteLength > 0) {
      await writer.write(trailingSlice);
    }
  }

  async push(slice: Uint8Array): Promise<void> {
    if (slice.byteLength === 0) return;

    if (this.mode === 'spilled') {
      this.byteLength += slice.byteLength;
      await this.activeWriter!.write(slice);
      return;
    }

    if (this.mode === 'candidate-text') {
      let validUtf8 = true;
      try {
        this.utf8Validator!.decode(slice, { stream: true });
      } catch {
        validUtf8 = false;
      }
      if (validUtf8) {
        this.byteLength += slice.byteLength;
        this.rawChunks.push(retainSlice(slice, this.detachInlineSlices));
        return;
      }
      this.utf8Validator = null;
      this.mode = 'binary';
    }

    this.byteLength += slice.byteLength;
    if (this.offload !== undefined && this.byteLength >= this.thresholdBytes) {
      await this.beginSpill(slice);
      return;
    }
    this.rawChunks.push(retainSlice(slice, this.detachInlineSlices));
  }

  async finish(): Promise<HttpMultipartPart> {
    const contentTypeMeta = this.contentType === undefined ? {} : { contentType: this.contentType };

    if (this.mode === 'candidate-text') {
      let validUtf8 = true;
      try {
        this.utf8Validator!.decode();
      } catch {
        validUtf8 = false;
      }
      this.utf8Validator = null;
      if (validUtf8) {
        const chunks = this.rawChunks;
        this.rawChunks = [];
        return {
          name: this.name,
          ...contentTypeMeta,
          value: decodeUtf8Chunks(chunks),
        };
      }
      this.mode = 'binary';
      if (this.offload !== undefined && this.byteLength >= this.thresholdBytes) {
        await this.beginSpill();
      }
    }

    if (this.mode === 'spilled') {
      const writer = this.activeWriter!;
      this.activeWriter = null;
      await writer.finish();
      return {
        name: this.name,
        ...contentTypeMeta,
        value: buildLazyUploadedFile(
          this.uploadName,
          this.mediaType,
          writer.fileKey,
          this.byteLength,
        ),
      };
    }

    const chunks = this.rawChunks;
    this.rawChunks = [];
    return {
      name: this.name,
      ...contentTypeMeta,
      value: {
        name: this.uploadName,
        mediaType: this.mediaType,
        bytes: concatPartChunks(chunks, this.byteLength, this.detachInlineSlices),
      },
    };
  }

  async abort(reason?: unknown): Promise<void> {
    this.rawChunks = [];
    this.utf8Validator = null;
    const writer = this.activeWriter;
    this.activeWriter = null;
    if (writer !== null) {
      await writer.abort(reason);
    }
  }
}

export const createMultipartStreamParser = (
  options: MultipartStreamParserOptions,
): MultipartStreamParser => {
  const boundary = extractMultipartBoundary(options.contentType);
  if (boundary === null) {
    throw new MultipartParseError('Multipart Content-Type is missing a valid boundary');
  }
  const delimiter = textEncoder.encode(`--${boundary}`);
  const delimiterLen = delimiter.byteLength;
  const thresholdBytes = options.offload?.thresholdBytes ?? INBOUND_OFFLOAD_LEAF_THRESHOLD_BYTES;
  const detachInlineSlices = options.detachInlineSlices ?? true;

  let state: 'preamble' | 'headers' | 'body' | 'epilogue' = 'preamble';
  let atStreamStart = true;
  let tail: Uint8Array = EMPTY_BYTES;
  let dispositionValue: string | undefined;
  let partContentType: string | undefined;
  let partHeaderBytes = 0;
  let activePart: PartAccumulator | null = null;
  const parts: HttpMultipartPart[] = [];

  const resetPartHeaders = (): void => {
    dispositionValue = undefined;
    partContentType = undefined;
    partHeaderBytes = 0;
  };

  const abort = async (reason?: unknown): Promise<void> => {
    tail = EMPTY_BYTES;
    parts.length = 0;
    const part = activePart;
    activePart = null;
    if (part !== null) {
      await part.abort(reason);
    }
  };

  const checkAborted = async (): Promise<void> => {
    if (!options.signal?.aborted) return;
    const reason = signalAbortReason(options.signal);
    await abort(reason);
    throw reason;
  };

  return {
    async feed(chunk: Uint8Array): Promise<void> {
      await checkAborted();
      if (chunk.byteLength === 0 || state === 'epilogue') return;

      let buf: Uint8Array;
      if (tail.byteLength === 0) {
        buf = chunk;
      } else {
        buf = new Uint8Array(tail.byteLength + chunk.byteLength);
        buf.set(tail, 0);
        buf.set(chunk, tail.byteLength);
        tail = EMPTY_BYTES;
      }

      let cursor = 0;
      for (;;) {
        if (state === 'epilogue') {
          tail = EMPTY_BYTES;
          return;
        }

        if (state === 'preamble') {
          let searchPos = cursor;
          let matched = false;
          while (!matched) {
            const hit = indexOfBytes(buf, delimiter, searchPos);
            if (hit === -1) {
              const keepStart = Math.max(cursor, buf.byteLength - delimiterLen);
              if (keepStart > 0) atStreamStart = false;
              tail = keepStart < buf.byteLength ? buf.slice(keepStart) : EMPTY_BYTES;
              return;
            }
            const atLineStart = (atStreamStart && hit === 0) || (hit > 0 && buf[hit - 1] === 10);
            if (!atLineStart) {
              searchPos = hit + 1;
              continue;
            }
            const suffix = classifyBoundarySuffix(buf, hit + delimiterLen);
            if (suffix.kind === 'need-more') {
              const keepStart = hit > 0 ? hit - 1 : 0;
              if (keepStart > 0) atStreamStart = false;
              tail = buf.slice(keepStart);
              return;
            }
            if (suffix.kind === 'not-boundary') {
              searchPos = hit + 1;
              continue;
            }
            atStreamStart = false;
            cursor = suffix.nextCursor;
            if (suffix.kind === 'closing') {
              state = 'epilogue';
            } else {
              resetPartHeaders();
              state = 'headers';
            }
            matched = true;
          }
          continue;
        }

        if (state === 'headers') {
          let headerClosed = false;
          while (cursor < buf.byteLength) {
            const lf = buf.indexOf(10, cursor);
            if (lf === -1) {
              if (partHeaderBytes + (buf.byteLength - cursor) > MAX_PART_HEADER_BYTES) {
                throw new MultipartParseError('Multipart part header block exceeds maximum size');
              }
              tail = buf.slice(cursor);
              return;
            }
            partHeaderBytes += lf + 1 - cursor;
            if (partHeaderBytes > MAX_PART_HEADER_BYTES) {
              throw new MultipartParseError('Multipart part header block exceeds maximum size');
            }
            const lineEnd = lf > cursor && buf[lf - 1] === 13 ? lf - 1 : lf;
            if (lineEnd === cursor) {
              cursor = lf + 1;
              headerClosed = true;
              break;
            }
            const line = forgivingUtf8Decoder.decode(buf.subarray(cursor, lineEnd));
            const colon = line.indexOf(':');
            if (colon !== -1) {
              const headerName = line.slice(0, colon).trim().toLowerCase();
              const headerVal = line.slice(colon + 1).trim();
              if (headerName === 'content-disposition') {
                dispositionValue = headerVal;
              } else if (headerName === 'content-type') {
                partContentType = headerVal;
              }
            }
            cursor = lf + 1;
          }
          if (!headerClosed) {
            tail = EMPTY_BYTES;
            return;
          }
          if (dispositionValue === undefined) {
            throw new MultipartParseError('Multipart part is missing Content-Disposition header');
          }
          const disposition = parseContentDisposition(dispositionValue);
          if (disposition === null) {
            throw new MultipartParseError('Multipart part has invalid Content-Disposition header');
          }
          activePart = new PartAccumulator(
            disposition.name,
            disposition.filename,
            partContentType,
            options.offload,
            thresholdBytes,
            detachInlineSlices,
          );
          state = 'body';
          continue;
        }

        // state === 'body'
        let scanPos = cursor;
        let partClosed = false;
        while (!partClosed) {
          const hit = indexOfBytes(buf, delimiter, scanPos);
          if (hit === -1) {
            const safeEnd = Math.max(cursor, buf.byteLength - (delimiterLen + 1));
            if (safeEnd > cursor) {
              await activePart!.push(buf.subarray(cursor, safeEnd));
              cursor = safeEnd;
            }
            tail = cursor < buf.byteLength ? buf.slice(cursor) : EMPTY_BYTES;
            return;
          }
          if (hit <= cursor || buf[hit - 1] !== 10) {
            scanPos = hit + 1;
            continue;
          }
          const bodyEnd = hit - 1 > cursor && buf[hit - 2] === 13 ? hit - 2 : hit - 1;
          const suffix = classifyBoundarySuffix(buf, hit + delimiterLen);
          if (suffix.kind === 'need-more') {
            if (bodyEnd > cursor) {
              await activePart!.push(buf.subarray(cursor, bodyEnd));
              cursor = bodyEnd;
            }
            tail = buf.slice(cursor);
            return;
          }
          if (suffix.kind === 'not-boundary') {
            scanPos = hit + 1;
            continue;
          }
          if (bodyEnd > cursor) {
            await activePart!.push(buf.subarray(cursor, bodyEnd));
          }
          const finished = await activePart!.finish();
          activePart = null;
          parts.push(finished);
          cursor = suffix.nextCursor;
          if (suffix.kind === 'closing') {
            state = 'epilogue';
          } else {
            resetPartHeaders();
            state = 'headers';
          }
          partClosed = true;
        }
      }
    },

    async finish(): Promise<readonly HttpMultipartPart[]> {
      await checkAborted();
      if (state !== 'epilogue') {
        await abort();
        throw new MultipartParseError('Multipart body ended before closing boundary');
      }
      return parts;
    },

    abort,
  };
};

export const parseMultipartBytes = async (
  bytes: Uint8Array,
  contentType: string,
): Promise<readonly HttpMultipartPart[] | null> => {
  try {
    const parser = createMultipartStreamParser({
      contentType,
      detachInlineSlices: false,
    });
    await parser.feed(bytes);
    return await parser.finish();
  } catch (err) {
    if (err instanceof MultipartParseError) return null;
    throw err;
  }
};

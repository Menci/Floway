// Streaming RFC 7578 multipart/form-data serializer returning a ReplayableBody
// without copying uploaded file bytes into one contiguous buffer. Avoids Blob
// and FormData allocation so uploaded files remain plain immutable data across
// retries and pipeline handoffs, and streams lazy external blobs directly from
// FileStore without full-file buffering.
// https://www.rfc-editor.org/rfc/rfc7578
// https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#multipart-form-data

import { sha256 } from '@noble/hashes/sha2.js';

import { HttpBodySourceError, type ReplayableBody } from '@floway-dev/http';
import {
  decodeCanonicalBase64,
  encodeBase64,
  encodeHex,
  isLazyUploadedFile,
  type ExternalBlobRef,
  type HttpMultipartPart,
  type LazyText,
  type LazyTextBlobStore,
} from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();
const CRLF = textEncoder.encode('\r\n');
const BASE64_DECODE_STEP_CHARS = 64 * 1024;

type BodySegment =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'direct-binary-blob'; readonly blob: ExternalBlobRef }
  | { readonly kind: 'lazy-base64'; readonly lazy: LazyText; readonly byteLength: number };

const escapeQuotedParameter = (value: string): string =>
  value.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');

const validateMediaType = (mediaType: string): string => {
  if (mediaType === '') return 'application/octet-stream';
  if (/[\r\n]/.test(mediaType)) {
    throw new TypeError(`Invalid multipart Content-Type value: ${JSON.stringify(mediaType)}`);
  }
  return mediaType;
};

// 128-bit cryptographic random hex boundary (matching httpx / RFC 7578) avoids
// gateway-identifying prefixes and eliminates scanning multi-megabyte binary
// uploads for collisions (< 1e-31).
// https://github.com/encode/httpx/blob/e347fb5e93b91f7cf63a575f595f33db8d90fe20/httpx/_multipart.py#L235-L236
const randomBoundary = (): string => {
  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  return encodeHex(random);
};

const openLazyMultipartStream = (
  segments: readonly BodySegment[],
  fileStore: LazyTextBlobStore,
): ReadableStream<Uint8Array> => {
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelled = false;
  let cancelReason: unknown;

  const cancelActiveReader = async (reason?: unknown): Promise<void> => {
    const reader = activeReader;
    if (reader === null) return;
    activeReader = null;
    try {
      await reader.cancel(reason);
    } catch {
      // Underlying blob stream already closed or errored.
    } finally {
      reader.releaseLock();
    }
  };

  const streamVerifiedRawBlob = async function* (
    blob: ExternalBlobRef,
  ): AsyncGenerator<Uint8Array> {
    let stream: ReadableStream<Uint8Array> | null;
    try {
      stream = await fileStore.getStream(blob.fileKey);
    } catch (cause) {
      if (cancelled) return;
      throw new HttpBodySourceError(
        `Failed to open external lazy-text blob stream ${blob.fileKey}`,
        { cause },
      );
    }
    if (cancelled) {
      if (stream !== null) {
        try {
          await stream.cancel(cancelReason);
        } catch {
          // Ignore cancel error on an already-closed stream.
        }
      }
      return;
    }
    if (stream === null) {
      throw new HttpBodySourceError(`External lazy-text blob missing: ${blob.fileKey}`);
    }
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      reader = stream.getReader();
    } catch (cause) {
      throw new HttpBodySourceError(
        `Failed to acquire reader for external lazy-text blob stream ${blob.fileKey}`,
        { cause },
      );
    }
    activeReader = reader;
    const hash = sha256.create();
    let totalBytes = 0;
    let finished = false;
    try {
      for (;;) {
        let step: ReadableStreamReadResult<Uint8Array>;
        try {
          step = await reader.read();
        } catch (cause) {
          if (cancelled) return;
          throw new HttpBodySourceError(
            `Failed reading external lazy-text blob stream ${blob.fileKey}`,
            { cause },
          );
        }
        if (step.done) {
          finished = true;
          break;
        }
        if (cancelled) return;
        const chunk = step.value;
        if (!(chunk instanceof Uint8Array)) {
          throw new HttpBodySourceError(
            `External lazy-text blob stream yielded a non-Uint8Array chunk: ${blob.fileKey}`,
          );
        }
        if (chunk.byteLength === 0) continue;
        totalBytes += chunk.byteLength;
        if (totalBytes > blob.rawByteLength) {
          throw new HttpBodySourceError(
            `External lazy-text blob size mismatch for ${blob.fileKey}: expected ${blob.rawByteLength}, got more than ${blob.rawByteLength}`,
          );
        }
        hash.update(chunk);
        yield chunk;
      }
    } finally {
      if (activeReader === reader) {
        activeReader = null;
        if (!finished) {
          try {
            await reader.cancel(cancelReason);
          } catch {
            // Ignore cancel error when stream already closed or errored.
          }
        }
        reader.releaseLock();
      }
    }
    if (cancelled) return;
    if (totalBytes !== blob.rawByteLength) {
      throw new HttpBodySourceError(
        `External lazy-text blob size mismatch for ${blob.fileKey}: expected ${blob.rawByteLength}, got ${totalBytes}`,
      );
    }
    const actualSha256 = encodeHex(hash.digest());
    if (actualSha256 !== blob.sha256) {
      throw new HttpBodySourceError(`External lazy-text blob hash mismatch for ${blob.fileKey}`);
    }
  };

  const streamLazyBase64 = async function* (
    lazy: LazyText,
    expectedByteLength: number,
  ): AsyncGenerator<Uint8Array> {
    let carry = '';
    let sawPadding = false;
    let totalDecodedBytes = 0;

    const decodeTextChunk = function* (text: string): Generator<Uint8Array> {
      if (text.length === 0) return;
      if (sawPadding) {
        throw new HttpBodySourceError('Invalid canonical base64 in lazy multipart file: unexpected characters after padding');
      }
      let offset = 0;
      while (offset < text.length) {
        const remaining = text.length - offset;
        const take = Math.min(remaining, BASE64_DECODE_STEP_CHARS - carry.length);
        const piece = offset === 0 && take === text.length ? text : text.slice(offset, offset + take);
        offset += take;

        const combinedLen = carry.length + piece.length;
        if (combinedLen < 4) {
          carry += piece;
          continue;
        }
        const rem = combinedLen % 4;
        const processableLen = combinedLen - rem;
        let slice: string;
        if (carry.length === 0) {
          slice = rem === 0 ? piece : piece.slice(0, piece.length - rem);
          carry = rem === 0 ? '' : piece.slice(piece.length - rem);
        } else {
          const takeFromPiece = processableLen - carry.length;
          slice = carry + piece.slice(0, takeFromPiece);
          carry = piece.slice(takeFromPiece);
        }

        if (slice.endsWith('=')) {
          if (carry.length > 0 || offset < text.length) {
            throw new HttpBodySourceError('Invalid canonical base64 in lazy multipart file: unexpected characters after padding');
          }
          sawPadding = true;
        }

        const decoded = decodeCanonicalBase64(slice);
        if (decoded === null) {
          throw new HttpBodySourceError('Invalid canonical base64 in lazy multipart file');
        }
        totalDecodedBytes += decoded.byteLength;
        if (totalDecodedBytes > expectedByteLength) {
          throw new HttpBodySourceError(
            `Lazy multipart file decoded byteLength mismatch: expected ${expectedByteLength}, got more than ${expectedByteLength}`,
          );
        }
        if (decoded.byteLength > 0) yield decoded;
      }
    };

    for (const chunk of lazy.chunks) {
      if (cancelled) return;
      if (chunk.kind === 'inline') {
        yield* decodeTextChunk(chunk.text);
        continue;
      }

      const { blob } = chunk;
      if (blob.encoding === 'utf8') {
        // Preserve leading U+FEFF so a UTF-8 BOM is rejected by canonical Base64 validation.
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        for await (const rawChunk of streamVerifiedRawBlob(blob)) {
          let text: string;
          try {
            text = decoder.decode(rawChunk, { stream: true });
          } catch (cause) {
            throw new HttpBodySourceError(
              `External lazy-text blob contains invalid UTF-8: ${blob.fileKey}`,
              { cause },
            );
          }
          if (text.length > 0) yield* decodeTextChunk(text);
        }
        if (cancelled) return;
        let trailing: string;
        try {
          trailing = decoder.decode();
        } catch (cause) {
          throw new HttpBodySourceError(
            `External lazy-text blob contains invalid UTF-8 at EOF: ${blob.fileKey}`,
            { cause },
          );
        }
        if (trailing.length > 0) yield* decodeTextChunk(trailing);
        continue;
      }

      // Encode base64-binary blobs inside multi-chunk LazyText in 3-byte
      // multiples so padding is emitted only at the blob's final bytes.
      let binaryCarry = new Uint8Array(0);
      let encodedChars = 0;
      for await (const rawChunk of streamVerifiedRawBlob(blob)) {
        let combined: Uint8Array;
        if (binaryCarry.byteLength === 0) {
          combined = rawChunk;
        } else {
          combined = new Uint8Array(binaryCarry.byteLength + rawChunk.byteLength);
          combined.set(binaryCarry, 0);
          combined.set(rawChunk, binaryCarry.byteLength);
        }
        const rem = combined.byteLength % 3;
        const alignedLen = combined.byteLength - rem;
        if (alignedLen > 0) {
          const b64 = encodeBase64(combined.subarray(0, alignedLen));
          encodedChars += b64.length;
          yield* decodeTextChunk(b64);
        }
        binaryCarry = rem === 0 ? new Uint8Array(0) : combined.slice(alignedLen);
      }
      if (cancelled) return;
      if (binaryCarry.byteLength > 0) {
        const b64 = encodeBase64(binaryCarry);
        encodedChars += b64.length;
        yield* decodeTextChunk(b64);
      }
      if (encodedChars !== blob.textByteLength) {
        throw new HttpBodySourceError(
          `External lazy-text base64 length mismatch for ${blob.fileKey}: expected ${blob.textByteLength}, got ${encodedChars}`,
        );
      }
    }

    if (cancelled) return;
    if (carry.length > 0) {
      throw new HttpBodySourceError('Invalid canonical base64 in lazy multipart file: truncated base64 group');
    }
    if (totalDecodedBytes !== expectedByteLength) {
      throw new HttpBodySourceError(
        `Lazy multipart file decoded byteLength mismatch: expected ${expectedByteLength}, got ${totalDecodedBytes}`,
      );
    }
  };

  const generateSegments = async function* (): AsyncGenerator<Uint8Array> {
    for (const segment of segments) {
      if (cancelled) return;
      if (segment.kind === 'bytes') {
        yield segment.bytes;
      } else if (segment.kind === 'direct-binary-blob') {
        yield* streamVerifiedRawBlob(segment.blob);
      } else {
        yield* streamLazyBase64(segment.lazy, segment.byteLength);
      }
    }
  };

  const generator = generateSegments();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) return;
      try {
        const step = await generator.next();
        if (cancelled) return;
        if (step.done) {
          controller.close();
          return;
        }
        controller.enqueue(step.value);
      } catch (error) {
        if (cancelled) return;
        const bodySourceError = error instanceof HttpBodySourceError
          ? error
          : new HttpBodySourceError(
              error instanceof Error ? error.message : String(error),
              { cause: error },
            );
        cancelled = true;
        cancelReason = bodySourceError;
        await cancelActiveReader(bodySourceError);
        throw bodySourceError;
      }
    },
    async cancel(reason) {
      cancelled = true;
      cancelReason = reason;
      await cancelActiveReader(reason);
      await generator.return(undefined);
    },
  }, { highWaterMark: 0 });
};

export const encodeMultipartBody = (
  entries: readonly HttpMultipartPart[],
  fileStore?: LazyTextBlobStore,
): { readonly body: ReplayableBody; readonly contentType: string } => {
  const encodedParts: { readonly header: Uint8Array; readonly payload: BodySegment }[] = [];
  let lazyFileStore: LazyTextBlobStore | undefined;

  for (const entry of entries) {
    const escapedName = escapeQuotedParameter(entry.name);
    if (typeof entry.value === 'string') {
      const header = textEncoder.encode(
        `Content-Disposition: form-data; name="${escapedName}"\r\n\r\n`,
      );
      const payload = textEncoder.encode(entry.value);
      encodedParts.push({ header, payload: { kind: 'bytes', bytes: payload } });
    } else {
      const escapedFilename = escapeQuotedParameter(entry.value.name);
      const mediaType = validateMediaType(entry.value.mediaType);
      const header = textEncoder.encode(
        `Content-Disposition: form-data; name="${escapedName}"; filename="${escapedFilename}"\r\nContent-Type: ${mediaType}\r\n\r\n`,
      );
      if (!isLazyUploadedFile(entry.value)) {
        encodedParts.push({ header, payload: { kind: 'bytes', bytes: entry.value.bytes } });
      } else {
        if (fileStore === undefined) {
          throw new Error('Cannot serialize lazy multipart file part without a fileStore');
        }
        if (!Number.isSafeInteger(entry.value.byteLength) || entry.value.byteLength < 0) {
          throw new RangeError(`Invalid lazy multipart file byteLength: ${entry.value.byteLength}`);
        }
        lazyFileStore = fileStore;
        const { chunks } = entry.value.lazyBase64;
        const only = chunks.length === 1 ? chunks[0] : undefined;
        if (only?.kind === 'blob' && only.blob.encoding === 'base64-binary') {
          if (entry.value.byteLength !== only.blob.rawByteLength) {
            throw new Error(
              `Lazy multipart file byteLength mismatch for ${only.blob.fileKey}: expected ${only.blob.rawByteLength}, got ${entry.value.byteLength}`,
            );
          }
          encodedParts.push({ header, payload: { kind: 'direct-binary-blob', blob: only.blob } });
        } else {
          encodedParts.push({
            header,
            payload: {
              kind: 'lazy-base64',
              lazy: entry.value.lazyBase64,
              byteLength: entry.value.byteLength,
            },
          });
        }
      }
    }
  }

  const boundary = randomBoundary();
  const openingDelimiter = textEncoder.encode(`--${boundary}\r\n`);
  const closingDelimiter = textEncoder.encode(`--${boundary}--\r\n`);

  const segments: BodySegment[] = [];
  for (const part of encodedParts) {
    segments.push(
      { kind: 'bytes', bytes: openingDelimiter },
      { kind: 'bytes', bytes: part.header },
    );
    if (part.payload.kind !== 'bytes' || part.payload.bytes.byteLength > 0) {
      segments.push(part.payload);
    }
    segments.push({ kind: 'bytes', bytes: CRLF });
  }
  segments.push({ kind: 'bytes', bytes: closingDelimiter });

  let contentLength = 0;
  for (const segment of segments) {
    const segmentLength = segment.kind === 'bytes'
      ? segment.bytes.byteLength
      : segment.kind === 'direct-binary-blob'
        ? segment.blob.rawByteLength
        : segment.byteLength;
    contentLength += segmentLength;
    if (!Number.isSafeInteger(contentLength)) {
      throw new RangeError('Multipart body exceeds safe content length');
    }
  }

  let open: ReplayableBody['open'];
  if (lazyFileStore !== undefined) {
    const store = lazyFileStore;
    open = () => openLazyMultipartStream(segments, store);
  } else {
    const eagerChunks = segments.map(segment => {
      if (segment.kind !== 'bytes') {
        throw new Error('Unexpected lazy segment in eager multipart body');
      }
      return segment.bytes;
    });
    open = () => {
      let index = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index >= eagerChunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(eagerChunks[index]!);
          index += 1;
        },
      });
    };
  }

  const body: ReplayableBody = {
    contentLength,
    open,
  };

  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
};

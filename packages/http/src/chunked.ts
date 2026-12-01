// HTTP/1.1 chunked transfer-encoding decoder (RFC 9112 §7.1). The parser
// owns the reader once handed in; every terminal path cancels or releases
// the underlying reader lock.

import { concat, copy } from './bytes.ts';
import { HttpResponseError } from './errors.ts';
import { ASCII_DECODER } from './grammar.ts';

export const decodeChunked = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  head: Uint8Array,
): ReadableStream<Uint8Array> => {
  let buf = head;
  // `findCrlfFrom` is otherwise O(n) per call across the whole buffer; on
  // a stream of small chunks that turns into O(n²) total work. We track
  // how far we've already scanned so each new search resumes where the
  // previous one left off.
  let scanFrom = 0;
  let state: 'size' | 'data' | 'after-data-crlf' | 'trailers' = 'size';
  let need = 0;
  // Bound how much the trailer block can grow before we give up. Trailers
  // are unusual in practice; 64 KiB matches the response-header cap.
  const MAX_TRAILERS_BYTES = 64 * 1024;
  // Bound the chunk-size line (size hex + extensions + CRLF). Real chunk
  // sizes never need more than a handful of hex digits; an unboundedly
  // long extension is the only way to reach this cap, and it's a DoS.
  const MAX_CHUNK_SIZE_LINE = 1024;
  let trailerBytesSeen = 0;
  let cancelled = false;
  let released = false;
  let closing: Promise<void> | undefined;

  const releaseReader = (): void => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };

  const closeReader = (reason?: unknown): Promise<void> => {
    if (closing !== undefined) return closing;
    if (released) return Promise.resolve();
    closing = (async () => {
      try {
        await reader.cancel(reason);
      } catch {
        // Underlying transport may already be closed or errored.
      } finally {
        releaseReader();
      }
    })();
    return closing;
  };

  const fail = async (controller: ReadableStreamDefaultController<Uint8Array>, err: HttpResponseError, cancelSource: boolean): Promise<void> => {
    if (cancelSource) await closeReader(err);
    else releaseReader();
    if (!cancelled) controller.error(err);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          if (state === 'size') {
            const idx = findCrlfFrom(buf, scanFrom);
            if (idx < 0) {
              if (buf.byteLength > MAX_CHUNK_SIZE_LINE) {
                await fail(controller, new HttpResponseError(
                  `chunked: size line exceeded ${MAX_CHUNK_SIZE_LINE} bytes`,
                  'CHUNK_TOO_LONG',
                ), true);
                return;
              }
              scanFrom = Math.max(0, buf.byteLength - 1);
              const more = await reader.read();
              if (cancelled) return;
              if (more.done) {
                await fail(controller, new HttpResponseError('chunked: EOF in size', 'EOF'), false);
                return;
              }
              buf = concat(buf, more.value);
              continue;
            }
            if (idx > MAX_CHUNK_SIZE_LINE) {
              await fail(controller, new HttpResponseError(
                `chunked: size line exceeded ${MAX_CHUNK_SIZE_LINE} bytes`,
                'CHUNK_TOO_LONG',
              ), true);
              return;
            }
            const sizeLine = ASCII_DECODER.decode(buf.subarray(0, idx));
            const semi = sizeLine.indexOf(';');
            const hex = (semi < 0 ? sizeLine : sizeLine.slice(0, semi)).trim();
            // Strict hex validation. parseInt('1f garbage', 16) returns 31 —
            // a smuggling-adjacent path. Require a pure run of hex digits;
            // chunk extensions (after the `;`) are dropped by the slice
            // above before we get here.
            if (!/^[0-9a-fA-F]+$/.test(hex)) {
              await fail(controller, new HttpResponseError(
                `chunked: bad size line ${JSON.stringify(sizeLine)}`,
                'CHUNK_BAD_SIZE',
              ), true);
              return;
            }
            // The regex bounds the digits to hex but not the magnitude:
            // MAX_CHUNK_SIZE_LINE allows ~1024 digits, and parseInt overflows
            // to Infinity past ~256 hex digits (2^1028 > Number.MAX_VALUE).
            // An Infinity `need` would let a peer stream upstream bytes
            // unbounded, so cap to a 64-bit-ish chunk size before parsing.
            if (hex.length > 16) {
              await fail(controller, new HttpResponseError(
                'chunked: size line exceeds 64-bit chunk size',
                'CHUNK_BAD_SIZE',
              ), true);
              return;
            }
            need = parseInt(hex, 16);
            buf = buf.subarray(idx + 2);
            scanFrom = 0;
            state = need === 0 ? 'trailers' : 'data';
          } else if (state === 'data') {
            if (buf.byteLength === 0) {
              const more = await reader.read();
              if (cancelled) return;
              if (more.done) {
                await fail(controller, new HttpResponseError('chunked: EOF mid-data', 'EOF'), false);
                return;
              }
              buf = copy(more.value);
              continue;
            }
            const take = Math.min(buf.byteLength, need);
            controller.enqueue(copy(buf.subarray(0, take)));
            buf = buf.subarray(take);
            need -= take;
            if (need === 0) state = 'after-data-crlf';
            return;
          } else if (state === 'after-data-crlf') {
            while (buf.byteLength < 2) {
              const more = await reader.read();
              if (cancelled) return;
              if (more.done) {
                await fail(controller, new HttpResponseError(
                  'chunked: EOF before CRLF after data',
                  'EOF',
                ), false);
                return;
              }
              buf = concat(buf, more.value);
            }
            if (buf[0] !== 0x0d || buf[1] !== 0x0a) {
              await fail(controller, new HttpResponseError(
                'chunked: missing CRLF after data',
                'CHUNK_BAD_SIZE',
              ), true);
              return;
            }
            buf = buf.subarray(2);
            scanFrom = 0;
            state = 'size';
          } else if (state === 'trailers') {
            const idx = findCrlfFrom(buf, scanFrom);
            if (idx < 0) {
              // Bound the unconsumed buffer + already-consumed lines against
              // the cap, rather than accumulating buf.byteLength per iteration
              // (which double-counts the same bytes on every drip-fed read and
              // collapses the effective cap to O(sqrt(MAX_TRAILERS_BYTES))).
              if (trailerBytesSeen + buf.byteLength > MAX_TRAILERS_BYTES) {
                await fail(controller, new HttpResponseError(
                  `chunked: trailers exceeded ${MAX_TRAILERS_BYTES} bytes`,
                  'TRAILERS_TOO_LONG',
                ), true);
                return;
              }
              scanFrom = Math.max(0, buf.byteLength - 1);
              const more = await reader.read();
              if (cancelled) return;
              if (more.done) {
                await fail(controller, new HttpResponseError('chunked: EOF in trailers', 'EOF'), false);
                return;
              }
              buf = concat(buf, more.value);
              continue;
            }
            if (idx === 0) {
              await closeReader();
              if (!cancelled) controller.close();
              return;
            }
            trailerBytesSeen += idx + 2;
            if (trailerBytesSeen > MAX_TRAILERS_BYTES) {
              await fail(controller, new HttpResponseError(
                `chunked: trailers exceeded ${MAX_TRAILERS_BYTES} bytes`,
                'TRAILERS_TOO_LONG',
              ), true);
              return;
            }
            buf = buf.subarray(idx + 2);
            scanFrom = 0;
          }
        }
      } catch (err) {
        if (cancelled) return;
        releaseReader();
        throw err;
      }
    },
    async cancel(reason) {
      cancelled = true;
      await closeReader(reason);
    },
  });
};

const findCrlfFrom = (buf: Uint8Array, from: number): number => {
  for (let i = from; i + 1 < buf.byteLength; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
  }
  return -1;
};

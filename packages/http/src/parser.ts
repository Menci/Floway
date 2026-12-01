// HTTP/1.1 response-head parser + body-framing decoders + the
// wire-faithful → Web Response bridge.

import { isCausedBy } from './abort.ts';
import { copy } from './bytes.ts';
import { decodeChunked } from './chunked.ts';
import { HttpResponseError, HttpTransportError, UnsupportedContentEncodingError } from './errors.ts';
import { STATUS_LINE, TCHAR, trimFieldValueOws, validateFieldValueBytes } from './grammar.ts';
import { readHeadSection } from './read-head-section.ts';
import { mapReadableFailure, trackReadableFailure } from './readable.ts';
import type { FetchResponse, HttpContentDecoder, HttpContentDecoders, RawHttpResponse } from './types.ts';

/**
 * Bridge a wire-faithful {@link RawHttpResponse} to a Web `Response`. The
 * Web `Response` constructor rejects status outside 200..599 and rejects a
 * non-null body for 204/304 — both of which the wire can legitimately
 * carry — so the parser stays a pure wire decoder and this is the single
 * place that maps the parsed shape onto the Fetch standard's constraints.
 *
 * `parseHttpResponse` transparently skips 1xx interim heads, so anything
 * reaching this function should already be a final 2xx..5xx response.
 */
export const toWebResponse = (
  raw: RawHttpResponse,
  contentDecoders?: HttpContentDecoders,
): FetchResponse => {
  if (raw.status < 200 || raw.status > 599) {
    const error = new HttpResponseError(
      `status ${raw.status} is outside the Web Response constructible range 200..599`,
      'BAD_STATUS_LINE',
      { rfc: 'WHATWG Fetch §response-class' },
    );
    void raw.body.cancel(error).catch(() => {});
    throw error;
  }
  const { status } = raw;
  // The parsed status is final. Fetch requires a null body on 204, 205, and 304.
  // https://fetch.spec.whatwg.org/#null-body-status
  if (status === 204 || status === 205 || status === 304) {
    void raw.body.cancel().catch(() => {});
    return webResponse(raw, null, raw.headers);
  }
  const headers = new Headers(raw.headers);
  return webResponse(raw, decodeContentEncoding(raw.body, headers, contentDecoders), headers);
};

export const toSocketWebResponse = (raw: RawHttpResponse, contentDecoders?: HttpContentDecoders): FetchResponse => {
  try {
    return toWebResponse(raw, contentDecoders);
  } catch (error) {
    if (!(error instanceof UnsupportedContentEncodingError)) throw error;
    // The head is already usable. Report the unavailable decoder through the body.
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(error); } });
    return webResponse(raw, body, raw.headers);
  }
};

const webResponse = (raw: RawHttpResponse, body: ReadableStream<Uint8Array> | null, headers: Headers): FetchResponse => {
  const { status, statusText } = raw;
  const headerLines = raw.headerLines.filter(([name]) => headers.has(name));
  return Object.assign(new Response(body, { status, statusText, headers }), { headerLines });
};

// Native fetch transparently decodes gzip/deflate responses, but the socket
// transport starts at HTTP/1.1 framing and otherwise hands callers compressed
// bytes. Keep both paths on the same Response contract so protocol parsers see
// the advertised body rather than a content coding.
// Additional codecs come from the runtime, without importing its APIs here or
// changing the caller's Accept-Encoding. Each factory owns one decoding stream.
const nativeDecoder = (encoding: 'gzip' | 'deflate'): HttpContentDecoder => {
  const { readable, writable } = new DecompressionStream(encoding);
  return {
    readable,
    writable: writable as WritableStream<Uint8Array>,
    // Both decompression and its final flush reject invalid encoded bytes with TypeError.
    // https://compression.spec.whatwg.org/#decompress-and-enqueue-a-chunk
    // https://compression.spec.whatwg.org/#decompress-flush-and-enqueue
    isDataError: cause => cause instanceof TypeError,
  };
};

const portableContentDecoders: HttpContentDecoders = new Map([
  ['gzip', () => nativeDecoder('gzip')],
  ['deflate', () => nativeDecoder('deflate')],
]);

const decodeBody = (body: ReadableStream<Uint8Array>, codec: HttpContentDecoder): ReadableStream<Uint8Array> => {
  const { isDataError } = codec;
  if (isDataError === undefined) return body.pipeThrough(codec);

  // pipeThrough also propagates source failures. Record that error before it
  // crosses the codec so a source TypeError retains its own provenance.
  const input = trackReadableFailure(body);
  return mapReadableFailure(input.body.pipeThrough(codec), cause => {
    const { failure } = input;
    if (failure !== undefined && (cause === failure.cause || isCausedBy(cause, failure.cause))) return failure.cause;
    return isDataError(cause) ? new HttpTransportError(cause) : cause;
  });
};

const decodeContentEncoding = (
  body: ReadableStream<Uint8Array>,
  headers: Headers,
  contentDecoders?: HttpContentDecoders,
): ReadableStream<Uint8Array> => {
  const encoding = headers.get('content-encoding');
  if (encoding === null) return body;
  const codings = encoding.toLowerCase().split(',').map(coding => coding.trim()).filter(coding => coding !== 'identity');
  if (codings.length === 0) return body;
  try {
    // RFC 9110 §8.4 lists codings in application order; unwrap in reverse.
    // https://www.rfc-editor.org/rfc/rfc9110.html#section-8.4
    const factories = codings.reverse().map(coding => {
      const factory = contentDecoders?.get(coding) ?? portableContentDecoders.get(coding);
      if (factory === undefined) {
        const supported = [...new Set([...portableContentDecoders.keys(), ...(contentDecoders?.keys() ?? [])])];
        throw new UnsupportedContentEncodingError(
          `socket transport cannot decode upstream Content-Encoding ${JSON.stringify(coding)}; supported codings are ${supported.join(', ')}`,
        );
      }
      return factory;
    });
    for (const factory of factories) body = decodeBody(body, factory());
  } catch (error) {
    void body.cancel(error).catch(() => {});
    throw error;
  }

  headers.delete('content-encoding');
  headers.delete('content-length');
  return body;
};

/**
 * Parse an HTTP/1.1 response off a byte-stream reader. Returns a
 * wire-faithful struct rather than a Web `Response`: Response rejects 1xx
 * and refuses to carry a body for 204/304, but those are legal on the
 * wire. Bridge to a Response with {@link toWebResponse} when the caller
 * wants one.
 *
 * 1xx interim heads (100 Continue, 103 Early Hints, …) are read and
 * discarded transparently — RFC 9112 §6 mandates no body on a 1xx, so any
 * subsequent bytes are the next response head, which we re-parse on the
 * spot. The returned struct is always a non-1xx final response.
 */
export const parseHttpResponse = async (readable: ReadableStream<Uint8Array>): Promise<RawHttpResponse> => {
  const reader = readable.getReader();
  let buffer: Uint8Array = new Uint8Array(0);
  // Hand-off contract: on the success path the reader is moved into the body
  // framing stream, which then owns the lock. On every throw before that
  // hand-off the reader must release the lock — otherwise a downstream
  // `stream.readable.cancel(reason)` would land on a still-locked readable
  // and a swallowed TypeError, leaving the underlying transport dangling
  // until GC.
  try {
    while (true) {
      const result = await readResponseHead(reader, buffer);
      buffer = result.remainder;
      if (result.status >= 100 && result.status < 200) {
        // Interim response: no body to frame, no headers to surface. The
        // remainder bytes belong to the next response; loop back into
        // head-parsing with them already buffered.
        continue;
      }
      return finalizeResponse(reader, result);
    }
  } catch (err) {
    try { reader.releaseLock(); } catch { /* lock already released */ }
    throw err;
  }
};

interface ResponseHead {
  status: number;
  statusText: string;
  headers: Headers;
  headerLines: [string, string][];
  rawContentLengths: string[];
  rawTransferEncodings: string[];
  remainder: Uint8Array;
}

const readResponseHead = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  preBuffered: Uint8Array,
): Promise<ResponseHead> => {
  // Cap accumulation so a misbehaving upstream that streams headers
  // forever can't exhaust the runtime's heap. 64 KiB is two orders of
  // magnitude over any sane response-header block.
  const HEADER_BUFFER_CAP = 64 * 1024;
  const { statusLine, lines, remainder } = await readHeadSection(reader, preBuffered, {
    maxBytes: HEADER_BUFFER_CAP,
    decodeContext: 'response headers',
    eofError: receivedBytes => new HttpResponseError(
      `unexpected EOF before headers; got ${receivedBytes} bytes`,
      'EOF',
    ),
    overflowError: maxBytes => new HttpResponseError(
      `HTTP/1.1 response headers exceeded ${maxBytes} bytes without a terminator`,
      'HEADER_BUFFER_OVERFLOW',
    ),
  });
  // RFC 9112 §4: status-line = HTTP-version SP status-code SP reason-phrase.
  // Two distinct issues to call out separately for a useful error message:
  // (1) the line MUST start with HTTP/1.0 or HTTP/1.1 — llhttp dispatches
  //     HTTP/RTSP/ICE separately, so we surface anything that even begins
  //     `HTTP/` but isn't a supported version with a precise message.
  // (2) the second SP after the status code MUST be followed by a non-SP
  //     reason byte (or the line MUST end immediately — RFC 7230 erratum
  //     4087 permits an empty reason). A double SP between code and reason
  //     would silently absorb the extra SP into the reason in lenient
  //     parsers; llhttp's strict mode rejects it.
  if (!statusLine.startsWith('HTTP/')) {
    throw new HttpResponseError(
      `status line does not begin with HTTP/: ${JSON.stringify(statusLine)}`,
      'BAD_STATUS_LINE',
      { rfc: 'RFC 9112 §4' },
    );
  }
  const m = STATUS_LINE.exec(statusLine);
  if (!m) {
    throw new HttpResponseError(
      `bad status line: ${JSON.stringify(statusLine)}`,
      'BAD_STATUS_LINE',
      { rfc: 'RFC 9112 §4' },
    );
  }
  const status = parseInt(m[1]!, 10);
  // RFC 9110 §5.6.3: OWS = *( SP / HTAB ). The reason-phrase grammar
  // forbids leading OWS (enforced by the `\S` first-byte anchor) but
  // greedy `.*` keeps trailing SP/HTAB up to the CRLF, so a misbehaving
  // upstream sending `HTTP/1.1 200 OK   ` would otherwise surface
  // trailing whitespace through statusText. Trim it to match the
  // RawHttpResponse.statusText contract.
  const statusText = m[2]!.replace(/[ \t]+$/, '');

  const respHeaders = new Headers();
  // Every field line in wire order. `Headers` merges a repeated name into one
  // value, so this is the only lossless view of what the upstream sent.
  const headerLines: [string, string][] = [];
  // Track raw header lines so we can validate framing-related fields off
  // the unmerged values. `Headers.get('content-length')` collapses two
  // separate `Content-Length` headers into `5, 5` and `parseInt` then
  // accepts the first value silently — that's the classic HTTP-smuggling
  // shape (RFC 9112 §6.3 mandates rejecting messages with multiple
  // distinct Content-Lengths). Same applies to the chunked detection.
  const rawContentLengths: string[] = [];
  const rawTransferEncodings: string[] = [];
  // Bound the per-response header count alongside the existing 64 KiB
  // header-buffer cap. The byte cap already implies a rough ceiling, but
  // a stream of `A:` lines could stay under 64 KiB while still stuffing
  // tens of thousands of entries into the Headers map.
  const MAX_HEADER_COUNT = 100;
  if (lines.length > MAX_HEADER_COUNT) {
    throw new HttpResponseError(
      `HTTP/1.1 response has ${lines.length} header lines (max ${MAX_HEADER_COUNT})`,
      'TOO_MANY_HEADERS',
    );
  }
  for (const line of lines) {
    // RFC 9112 §5.2: obs-fold (a continuation line beginning with SP/HTAB)
    // is deprecated and MUST be rejected.
    const first = line.charCodeAt(0);
    if (first === 0x20 || first === 0x09) {
      throw new HttpResponseError(
        'obs-fold not supported (RFC 9112 §5.2)',
        'OBS_FOLD',
        { rfc: 'RFC 9112 §5.2' },
      );
    }
    const idx = line.indexOf(':');
    if (idx < 0) {
      throw new HttpResponseError(
        `header line missing colon: ${JSON.stringify(line)}`,
        'BAD_HEADERS',
        { rfc: 'RFC 9112 §5' },
      );
    }
    const name = line.slice(0, idx);
    if (!TCHAR.test(name)) {
      throw new HttpResponseError(
        `invalid header name: ${JSON.stringify(name)}`,
        'BAD_HEADERS',
        { rfc: 'RFC 9110 §5.1' },
      );
    }
    const value = trimFieldValueOws(line.slice(idx + 1));
    validateFieldValueBytes(value, hex => new HttpResponseError(
      `invalid control byte 0x${hex} in header value for ${JSON.stringify(name)}`,
      'BAD_HEADERS',
      { rfc: 'RFC 9110 §5.5' },
    ));
    const lower = name.toLowerCase();
    if (lower === 'content-length') rawContentLengths.push(value);
    else if (lower === 'transfer-encoding') rawTransferEncodings.push(value);
    respHeaders.append(name, value);
    headerLines.push([name, value]);
  }

  return { status, statusText, headers: respHeaders, headerLines, rawContentLengths, rawTransferEncodings, remainder };
};

const finalizeResponse = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  head: ResponseHead,
): RawHttpResponse => {
  const { status, statusText, headers, headerLines, rawContentLengths, rawTransferEncodings, remainder } = head;

  // RFC 9112 §6.3: a message with both Transfer-Encoding and
  // Content-Length is an error (the sender is broken or actively
  // smuggling). Reject loud rather than picking one.
  if (rawTransferEncodings.length > 0 && rawContentLengths.length > 0) {
    throw new HttpResponseError(
      'HTTP/1.1 response has both Transfer-Encoding and Content-Length',
      'CL_AND_TE',
      { rfc: 'RFC 9112 §6.3' },
    );
  }
  // RFC 9112 §6.3: multiple Content-Length values are an error unless
  // every value is the same single token. We forbid duplicates outright.
  if (rawContentLengths.length > 1) {
    throw new HttpResponseError(
      `HTTP/1.1 response has ${rawContentLengths.length} Content-Length headers`,
      'MULTIPLE_CL',
      { rfc: 'RFC 9112 §6.3' },
    );
  }

  // Parse Transfer-Encoding as a token list; `chunked` MUST be the final
  // (or only) coding. Anything else (gzip, identity, etc.) framed without
  // chunked has no defined termination and we don't decode them anyway.
  const teTokens = rawTransferEncodings
    .flatMap(v => v.split(','))
    .map(t => t.trim().toLowerCase())
    .filter(t => t !== '');
  const teIsChunked = teTokens.length > 0 && teTokens[teTokens.length - 1] === 'chunked';
  if (teTokens.length > 0 && !teIsChunked) {
    throw new HttpResponseError(
      `HTTP/1.1 response has Transfer-Encoding without chunked: ${teTokens.join(',')}`,
      'TE_NOT_CHUNKED',
      { rfc: 'RFC 9112 §6.1' },
    );
  }
  if (teTokens.filter(t => t === 'chunked').length > 1) {
    throw new HttpResponseError(
      'HTTP/1.1 response has chunked listed more than once in Transfer-Encoding',
      'TE_DOUBLE_CHUNKED',
      { rfc: 'RFC 9112 §6.1' },
    );
  }
  const contentLength = rawContentLengths[0] ?? null;

  let body: ReadableStream<Uint8Array>;
  // The decoded body no longer carries the coding, so the field describing it
  // leaves both views together.
  let lines: [string, string][] = headerLines;
  if (teIsChunked) {
    body = decodeChunked(reader, remainder);
    headers.delete('transfer-encoding');
    lines = headerLines.filter(([name]) => name.toLowerCase() !== 'transfer-encoding');
  } else if (contentLength !== null) {
    const total = parseInt(contentLength, 10);
    if (!Number.isFinite(total) || total < 0 || String(total) !== contentLength) {
      throw new HttpResponseError(
        `HTTP/1.1 response has malformed Content-Length: ${JSON.stringify(contentLength)}`,
        'BAD_CL',
        { rfc: 'RFC 9112 §6.2' },
      );
    }
    body = lengthBody(reader, remainder, total);
  } else {
    body = untilEofBody(reader, remainder);
  }

  return { status, statusText, headers, headerLines: lines, body };
};

const makeReaderGuard = (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  let released = false;
  let closing: Promise<void> | undefined;
  const release = (): void => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  const close = (reason?: unknown): Promise<void> => {
    if (closing !== undefined) return closing;
    if (released) return Promise.resolve();
    closing = (async () => {
      try {
        await reader.cancel(reason);
      } catch {
        // Underlying transport may already be closed or errored.
      } finally {
        release();
      }
    })();
    return closing;
  };
  return { release, close };
};

// Body framing — Content-Length. Frames the body to exactly `total` bytes:
// surfaces TRAILING_BODY_BYTES if the transport delivers more (the next
// message of a keep-alive connection in our non-keep-alive world means the
// upstream is broken) and EOF if it delivers less.
const lengthBody = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  head: Uint8Array,
  total: number,
): ReadableStream<Uint8Array> => {
  let consumed = 0;
  let cancelled = false;
  const guard = makeReaderGuard(reader);
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      if (head.byteLength > total) {
        const error = new HttpResponseError(
          `trailing bytes after Content-Length boundary (${head.byteLength - total} extra in head)`,
          'TRAILING_BODY_BYTES',
        );
        await guard.close(error);
        if (!cancelled) controller.error(error);
        return;
      }
      if (head.byteLength) {
        controller.enqueue(head);
        consumed += head.byteLength;
      }
      if (consumed >= total) {
        await guard.close();
        if (!cancelled) controller.close();
      }
    },
    async pull(controller) {
      // One transport read per pull — the stream's desiredSize is
      // re-evaluated between pulls, so a `while (consumed < total)` here
      // would drain the entire CL body into the controller queue at once
      // and bypass back-pressure (mirrors `untilEofBody` and the chunked
      // decoder's data branch). A 20 MiB JSON body under a slow consumer
      // would otherwise pin its full size in memory.
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (err) {
        if (cancelled) return;
        guard.release();
        throw err;
      }
      if (cancelled) return;
      if (result.done) {
        guard.release();
        controller.error(new HttpResponseError(
          `upstream EOF after ${consumed}/${total} body bytes`,
          'EOF',
        ));
        return;
      }
      const { value } = result;
      const remain = total - consumed;
      if (value.byteLength <= remain) {
        controller.enqueue(copy(value));
        consumed += value.byteLength;
      } else {
        controller.enqueue(copy(value.subarray(0, remain)));
        consumed += remain;
        const error = new HttpResponseError(
          `trailing bytes after Content-Length boundary (${value.byteLength - remain} extra)`,
          'TRAILING_BODY_BYTES',
        );
        await guard.close(error);
        if (!cancelled) controller.error(error);
        return;
      }
      if (consumed >= total) {
        await guard.close();
        if (!cancelled) controller.close();
      }
    },
    async cancel(reason) {
      cancelled = true;
      await guard.close(reason);
    },
  });
};

const untilEofBody = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  head: Uint8Array,
): ReadableStream<Uint8Array> => {
  let cancelled = false;
  const guard = makeReaderGuard(reader);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (head.byteLength) controller.enqueue(head);
    },
    async pull(controller) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (err) {
        if (cancelled) return;
        guard.release();
        throw err;
      }
      if (cancelled) return;
      if (result.done) {
        guard.release();
        controller.close();
      } else {
        controller.enqueue(copy(result.value));
      }
    },
    async cancel(reason) {
      cancelled = true;
      await guard.close(reason);
    },
  });
};

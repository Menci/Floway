import { toInternalDebugError, type InternalDebugError } from './error.ts';
import type { ProtocolError, ProtocolResult, ProtocolStream, ProtocolStreamError } from './pipeline-facts.ts';
import { getHeader, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import type { HostScope, ManagedStream, ProducerScope, Result } from '@floway-dev/pipeline';
import { isEventStreamMediaType, parseJSONWithRawNumbers } from '@floway-dev/protocols/common';

export type FormatProtocolError<Body = unknown> = (status: number | null, message: string, diagnostic?: InternalDebugError) => Body;

type HttpByteStream = ManagedStream<Uint8Array, HttpStreamError>;
type ByteResults = AsyncIterable<Result<Uint8Array, HttpStreamError>>;
type StreamItems<Event> = AsyncGenerator<Result<Event, ProtocolStreamError>, void, unknown>;

export type ProtocolStreamDecoder<Event> = (source: ByteResults) => StreamItems<Event>;

type HttpHead = Omit<HttpResponseFact, 'body'>;
type HttpWithoutBody = HttpHead & { body: null };

export interface ParsedResponse<Outcome> {
  http: HttpWithoutBody | null;
  outcome: Outcome | ProtocolError;
}

const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

const ioError = <Body>(
  error: HttpStreamError,
  status: number | null,
  format: FormatProtocolError<Body>,
): ProtocolError<Body> => {
  if (error.kind === 'abort') return { kind: 'error', source: 'local', error: format(499, 'Upstream request cancelled') };
  const diagnostic = toInternalDebugError(error.cause);
  return { kind: 'error', source: 'upstream', error: format(status, diagnostic.message, diagnostic) };
};

export const httpDialError = <Body>(
  error: HttpStreamError,
  format: FormatProtocolError<Body>,
): ProtocolError<Body> => ioError(error, null, format);

const parseJson = (text: string, rawNumbers: boolean): Result<unknown, SyntaxError> => {
  try {
    return { ok: true, value: rawNumbers ? parseJSONWithRawNumbers(text) : JSON.parse(text) };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { ok: false, error };
  }
};

export const parseJsonBody = (bytes: Uint8Array): Result<unknown, SyntaxError> =>
  parseJson(new TextDecoder().decode(bytes), false);

export const parseJsonBodyWithRawNumbers = (bytes: Uint8Array): Result<unknown, SyntaxError> =>
  parseJson(new TextDecoder().decode(bytes), true);

const bodyLimitExceeded = (limit: number): RangeError => new RangeError(`Upstream response body exceeds ${limit} bytes`);

export const readUpstreamBody = async (
  body: HttpResponseFact['body'],
  scope: HostScope,
  maxBodyBytes: number,
): Promise<Result<Uint8Array, HttpStreamError>> => {
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError(`Invalid upstream response body limit: ${maxBodyBytes}`);
  }
  if (body === null) return { ok: true, value: new Uint8Array() };
  if (body instanceof Uint8Array) {
    if (body.byteLength > maxBodyBytes) throw bodyLimitExceeded(maxBodyBytes);
    return { ok: true, value: body };
  }

  const chunks: Uint8Array[] = [];
  let length = 0;
  const cursor = scope.read(body);
  for await (const chunk of cursor) {
    if (!chunk.ok) return chunk;
    const bytes = chunk.value.byteLength;
    if (bytes > maxBodyBytes - length) {
      cursor.discard();
      throw bodyLimitExceeded(maxBodyBytes);
    }
    if (bytes === 0) continue;
    chunks.push(chunk.value);
    length += bytes;
  }
  if (chunks.length === 1) return { ok: true, value: chunks[0]! };
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, value: bytes };
};

const isSuccessful = ({ status }: HttpHead): boolean => status >= 200 && status < 300;

const badGatewayHead = (http: HttpWithoutBody): HttpWithoutBody => ({
  ...http,
  status: 502,
  statusText: 'Bad Gateway',
});

const parseErrorResponse = async (
  response: HttpResponseFact,
  http: HttpWithoutBody,
  scope: HostScope,
  format: FormatProtocolError,
  maxBodyBytes: number,
): Promise<ParsedResponse<never>> => {
  const body = await readUpstreamBody(response.body, scope, maxBodyBytes);
  if (!body.ok) {
    if (body.error.kind === 'abort') return { http: null, outcome: httpDialError(body.error, format) };
    return { http, outcome: ioError(body.error, http.status, format) };
  }
  const text = new TextDecoder().decode(body.value);
  const parsed = parseJson(text, false);
  return {
    http,
    outcome: { kind: 'error', source: 'upstream', error: parsed.ok ? parsed.value : format(http.status, text) },
  };
};

const BODY_SNIPPET_CHARS = 1024;
// Account for a leading 3-byte UTF-8 BOM alongside worst-case 4-byte codepoints
// so a single bounded slice always crosses BODY_SNIPPET_CHARS without decoding
// an entire multi-megabyte chunk.
const MAX_SNIPPET_BYTES = (BODY_SNIPPET_CHARS + 1) * 4 + 3;

const truncateSnippet = (text: string): string => {
  const lastCode = text.charCodeAt(BODY_SNIPPET_CHARS - 1);
  const cut = lastCode >= 0xd800 && lastCode <= 0xdbff ? BODY_SNIPPET_CHARS - 1 : BODY_SNIPPET_CHARS;
  return `${text.slice(0, cut)}...[truncated]`;
};

const readBodySnippet = async (
  body: HttpResponseFact['body'],
  scope: HostScope,
): Promise<Result<string, HttpStreamError>> => {
  const decoder = new TextDecoder();
  let text = '';
  if (body instanceof Uint8Array) {
    text = body.byteLength > MAX_SNIPPET_BYTES
      ? decoder.decode(body.subarray(0, MAX_SNIPPET_BYTES), { stream: true })
      : decoder.decode(body);
  } else if (body !== null) {
    const cursor = scope.read(body);
    let truncated = false;
    for await (const item of cursor) {
      if (!item.ok) return item;
      const slice = item.value.byteLength > MAX_SNIPPET_BYTES ? item.value.subarray(0, MAX_SNIPPET_BYTES) : item.value;
      text += decoder.decode(slice, { stream: true });
      if (text.length > BODY_SNIPPET_CHARS) {
        truncated = true;
        cursor.discard();
        break;
      }
    }
    if (!truncated) text += decoder.decode();
  }
  if (text.length === 0) return { ok: true, value: '<empty>' };
  if (text.length > BODY_SNIPPET_CHARS) text = truncateSnippet(text);
  return { ok: true, value: text };
};

const parseStream = async function* <Event>(
  source: HttpByteStream,
  scope: HostScope,
  decode: ProtocolStreamDecoder<Event>,
): StreamItems<Event> {
  const cursor = scope.read(source);
  const readState: { current: 'reading' | 'err-delivered' | 'done' } = { current: 'reading' };
  const bytes: ByteResults = {
    [Symbol.asyncIterator]: () => ({
      async next() {
        const item = await cursor.next();
        if (item.done) readState.current = 'done';
        else if (!item.value.ok) readState.current = 'err-delivered';
        return item;
      },
    }),
  };

  for await (const item of decode(bytes)) {
    yield item;
    if (!item.ok) {
      if (readState.current === 'reading') cursor.discard();
      return;
    }
  }
  if (readState.current === 'err-delivered') {
    throw new Error('The protocol decoder returned normally after receiving an HTTP body error');
  }
  if (readState.current === 'reading') {
    throw new Error('The protocol decoder returned before reading the HTTP body to native done');
  }
};

export const parseUpstreamResult = async <Output>(
  response: HttpResponseFact,
  scope: HostScope,
  decode: (body: Uint8Array, head: HttpWithoutBody) => Result<Output, unknown>,
  format: FormatProtocolError,
  limits: { maxResultBodyBytes: number; maxErrorBodyBytes: number },
): Promise<ParsedResponse<ProtocolResult<Output>>> => {
  const http: HttpWithoutBody = { ...response, body: null };
  if (!isSuccessful(http)) {
    return await parseErrorResponse(response, http, scope, format, limits.maxErrorBodyBytes);
  }
  const body = await readUpstreamBody(response.body, scope, limits.maxResultBodyBytes);
  if (!body.ok) {
    if (body.error.kind === 'abort') return { http: null, outcome: httpDialError(body.error, format) };
    return { http: badGatewayHead(http), outcome: ioError(body.error, 502, format) };
  }
  const parsed = decode(body.value, http);
  if (!parsed.ok) {
    return {
      http: badGatewayHead(http),
      outcome: { kind: 'error', source: 'upstream', error: format(502, messageOf(parsed.error)) },
    };
  }
  return { http, outcome: { kind: 'result', result: parsed.value } };
};

export const parseUpstreamStream = async <Event>(
  response: HttpResponseFact,
  scope: ProducerScope,
  decode: ProtocolStreamDecoder<Event>,
  format: FormatProtocolError,
  maxErrorBodyBytes: number,
): Promise<ParsedResponse<ProtocolStream<Event>>> => {
  const http: HttpWithoutBody = { ...response, body: null };
  if (!isSuccessful(http)) {
    return await parseErrorResponse(response, http, scope, format, maxErrorBodyBytes);
  }
  const { body } = response;
  const contentType = getHeader(http.headers, 'content-type');
  if (body === null || typeof contentType !== 'string' || !isEventStreamMediaType(contentType)) {
    const snippet = await readBodySnippet(body, scope);
    if (!snippet.ok) {
      if (snippet.error.kind === 'abort') return { http: null, outcome: httpDialError(snippet.error, format) };
      return { http: badGatewayHead(http), outcome: ioError(snippet.error, 502, format) };
    }
    const mediaType = typeof contentType === 'string' ? contentType : 'unknown';
    const message = `Upstream returned ${http.status} with content-type "${mediaType}" but a stream is required. Body: ${snippet.value}`;
    return { http: badGatewayHead(http), outcome: { kind: 'error', source: 'upstream', error: format(502, message) } };
  }
  if (body instanceof Uint8Array) throw new Error('A streaming upstream response requires an unopened HTTP body stream');
  const stream = scope.wrapStream(body, (inner, producer) => parseStream(inner, producer, decode));
  return { http, outcome: { kind: 'stream', stream } };
};

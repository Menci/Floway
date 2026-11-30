import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import {
  httpDialError,
  parseJsonBodyWithRawNumbers,
  parseUpstreamResult,
  parseUpstreamStream,
  protocolErrorDebugFields,
  type FormatProtocolError,
  type ParsedResponse,
  type ProtocolResult,
  type ProtocolStream,
  type ProtocolStreamDecoder,
} from '@floway-dev/upstream';

export const ERROR_BODY_LIMIT = 1024 * 1024;
export const BODY_LIMITS = { maxResultBodyBytes: 32 * 1024 * 1024, maxErrorBodyBytes: ERROR_BODY_LIMIT };

const errorType = (status: number | null): string =>
  status === null || status >= 500 ? 'api_error' : 'invalid_request_error';

export const formatOpenAIError: FormatProtocolError = (status, message, diagnostic) => ({
  error: { type: errorType(status), message, ...protocolErrorDebugFields(diagnostic) },
});

export const formatAnthropicError: FormatProtocolError = (status, message, diagnostic) => ({
  type: 'error',
  error: { type: errorType(status), message, ...protocolErrorDebugFields(diagnostic) },
});

type BodyReader = Parameters<typeof parseUpstreamResult>[1];
type BodyProducer = Parameters<typeof parseUpstreamStream>[1];
type ResponseDecoder<Output> = Parameters<typeof parseUpstreamResult<Output>>[2];

export const decodeAnswer = async <Outcome>(
  http: HttpResponseFact | null,
  failure: HttpStreamError | undefined,
  format: FormatProtocolError,
  decode: (response: HttpResponseFact) => Promise<ParsedResponse<Outcome>>,
): Promise<ParsedResponse<Outcome>> => {
  if (failure !== undefined) {
    return { http: null, outcome: httpDialError(failure, format) };
  }
  if (http === null) throw new Error('Expected Ollama HTTP response headers or a dial error');
  return await decode(http);
};

export const decodeStream = <Event>(
  http: HttpResponseFact | null,
  failure: HttpStreamError | undefined,
  scope: BodyProducer,
  format: FormatProtocolError,
  decode: ProtocolStreamDecoder<Event>,
): Promise<ParsedResponse<ProtocolStream<Event>>> =>
  decodeAnswer(http, failure, format, response => parseUpstreamStream(response, scope, decode, format, ERROR_BODY_LIMIT));

export const decodeResult = <Output>(
  http: HttpResponseFact | null,
  failure: HttpStreamError | undefined,
  scope: BodyReader,
  format: FormatProtocolError,
  decode: ResponseDecoder<Output>,
): Promise<ParsedResponse<ProtocolResult<Output>>> =>
  decodeAnswer(http, failure, format, response => parseUpstreamResult(response, scope, decode, format, BODY_LIMITS));

export const decodeJson = <Output>(
  body: Uint8Array,
  decode: (json: unknown) => Result<Output, unknown>,
): Result<Output, unknown> => {
  const json = parseJsonBodyWithRawNumbers(body);
  return json.ok ? decode(json.value) : json;
};

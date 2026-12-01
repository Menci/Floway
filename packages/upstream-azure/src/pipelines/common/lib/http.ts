import { setHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { secret, type HostScope, type ProducerScope, type Result } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import {
  httpDialError,
  parseJsonBody,
  parseUpstreamResult,
  parseUpstreamStream,
  protocolErrorDebugFields,
  type FormatProtocolError,
  type ParsedResponse,
  type ProtocolResult,
  type ProtocolStream,
  type ProtocolStreamDecoder,
} from '@floway-dev/upstream';

export type AzureSurface = 'openai' | 'anthropic';

export interface SerializedAzureBody {
  readonly body: Uint8Array;
  readonly contentType: string;
}

// https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-models-claude
const AZURE_ANTHROPIC_VERSION = '2023-06-01';

const textEncoder = new TextEncoder();

export const serializeJsonBody = (payload: object): SerializedAzureBody => ({
  body: textEncoder.encode(JSON.stringify(payload)),
  contentType: 'application/json',
});

// https://learn.microsoft.com/en-us/azure/foundry/openai/reference
// https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-models-claude
export const azureHeaders = (
  headers: HttpHeaders,
  apiKey: string,
  contentType: string,
  surface: AzureSurface = 'openai',
): HttpHeaders => {
  const credential = secret(apiKey);
  const authenticated = surface === 'openai'
    ? setHeader(headers, 'api-key', credential)
    : setHeader(setHeader(headers, 'x-api-key', credential), 'anthropic-version', AZURE_ANTHROPIC_VERSION);
  return setHeader(authenticated, 'content-type', contentType);
};

const isInvalidRequestStatus = (status: number | null): boolean => status !== null && status >= 400 && status < 500;

export const formatOpenAIError: FormatProtocolError = (status, message, diagnostic) => ({
  error: {
    type: isInvalidRequestStatus(status) ? 'invalid_request_error' : 'server_error',
    message,
    ...protocolErrorDebugFields(diagnostic),
  },
});

export const formatAnthropicError: FormatProtocolError = (status, message, diagnostic) => ({
  type: 'error',
  error: {
    type: isInvalidRequestStatus(status) ? 'invalid_request_error' : 'api_error',
    message,
    ...protocolErrorDebugFields(diagnostic),
  },
});

export const decodeJsonBody = <Output>(
  bytes: Uint8Array,
  decode: (body: unknown) => Result<Output, Error>,
): Result<Output, Error> => {
  const parsed = parseJsonBody(bytes);
  return parsed.ok ? decode(parsed.value) : parsed;
};

export const decodeJsonObject = (bytes: Uint8Array): Result<JsonObject, Error> =>
  decodeJsonBody(bytes, body => isJsonObject(body)
    ? { ok: true, value: body }
    : { ok: false, error: new Error('Expected a JSON object in the Azure response') });

export const MAX_AZURE_RESULT_BODY_BYTES = 16 * 1024 * 1024;
// Image results can contain a batch of base64-encoded images.
export const MAX_AZURE_IMAGE_RESULT_BODY_BYTES = 128 * 1024 * 1024;
export const MAX_AZURE_ERROR_BODY_BYTES = 1024 * 1024;

type ResultDecoder<Output> = Parameters<typeof parseUpstreamResult<Output>>[2];

const requireResponse = (http: HttpResponseFact | null): HttpResponseFact => {
  if (http === null) throw new Error('Azure dial completed without response headers or an HTTP error');
  return http;
};

export const parseAzureResult = async <Output>(
  http: HttpResponseFact | null,
  failure: HttpStreamError | undefined,
  scope: HostScope,
  decode: ResultDecoder<Output>,
  format: FormatProtocolError = formatOpenAIError,
  maxResultBodyBytes = MAX_AZURE_RESULT_BODY_BYTES,
): Promise<ParsedResponse<ProtocolResult<Output>>> => {
  if (failure !== undefined) return { http: null, outcome: httpDialError(failure, format) };
  return await parseUpstreamResult(requireResponse(http), scope, decode, format, {
    maxResultBodyBytes,
    maxErrorBodyBytes: MAX_AZURE_ERROR_BODY_BYTES,
  });
};

export const parseAzureStream = async <Event>(
  http: HttpResponseFact | null,
  failure: HttpStreamError | undefined,
  scope: ProducerScope,
  decode: ProtocolStreamDecoder<Event>,
  format: FormatProtocolError = formatOpenAIError,
): Promise<ParsedResponse<ProtocolStream<Event>>> => {
  if (failure !== undefined) return { http: null, outcome: httpDialError(failure, format) };
  return await parseUpstreamStream(requireResponse(http), scope, decode, format, MAX_AZURE_ERROR_BODY_BYTES);
};

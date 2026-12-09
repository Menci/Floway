import type { GeminiGenerateContentErrorResponse, GeminiGenerateContentStreamEvent } from './index.ts';
import type { DecodedProtocolError } from '../common/error.ts';
import { isJsonObject } from '../common/json.ts';
import type { BufferedHttpBody } from '../common/request-body.ts';

// Google RPC status names for the HTTP error codes used by this protocol.
// https://ai.google.dev/api/rest/v1beta/Status
const HTTP_ERROR_STATUSES = new Map<number, string>([
  [400, 'INVALID_ARGUMENT'],
  [401, 'UNAUTHENTICATED'],
  [403, 'PERMISSION_DENIED'],
  [404, 'NOT_FOUND'],
  [408, 'DEADLINE_EXCEEDED'],
  [409, 'ABORTED'],
  [429, 'RESOURCE_EXHAUSTED'],
  [500, 'INTERNAL'],
  [501, 'UNIMPLEMENTED'],
  [502, 'UNAVAILABLE'],
  [503, 'UNAVAILABLE'],
  [504, 'DEADLINE_EXCEEDED'],
]);

export const geminiGenerateContentStatusForHttpStatus = (status: number): string | undefined =>
  HTTP_ERROR_STATUSES.get(status);

export const googleRpcHttpStatusCode = (status: number): number =>
  Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;

// Official Google GenAI SDKs treat a GenerateContent chunk as an error only
// when `error` is a non-null object; relays may emit `"error": null` alongside
// ordinary candidate payloads.
// https://github.com/googleapis/js-genai/blob/97eabfecdbaf7765eb15cf727253965044ae79ff/src/_api_client.ts#L1151-L1157
// https://github.com/googleapis/go-genai/blob/ecccb17b76e7569a3e2fd2e9fc2e7cc5c689854d/api_client.go#L511-L519
export const isGeminiGenerateContentErrorEvent = (
  event: GeminiGenerateContentStreamEvent,
): event is GeminiGenerateContentErrorResponse =>
  'error' in event && isJsonObject(event.error);

const isGeminiGenerateContentErrorResponse = (
  value: unknown,
): value is GeminiGenerateContentErrorResponse => {
  if (!isJsonObject(value)) return false;
  const error = value.error;
  if (!isJsonObject(error)) return false;
  return typeof error.code === 'number'
    && typeof error.message === 'string'
    && typeof error.status === 'string';
};

// `:streamGenerateContent` returns non-2xx errors wrapped in a single-element JSON array.
// https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
export const decodeGeminiGenerateContentError = (
  body: BufferedHttpBody,
): DecodedProtocolError<GeminiGenerateContentErrorResponse> | null => {
  if (body.kind !== 'json') return null;
  const candidate = Array.isArray(body.value) && body.value.length === 1 ? body.value[0] : body.value;
  if (!isGeminiGenerateContentErrorResponse(candidate)) return null;
  return {
    error: candidate,
    httpStatus: googleRpcHttpStatusCode(candidate.error.code),
  };
};

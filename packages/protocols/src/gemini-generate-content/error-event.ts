import { googleRpcHttpStatusCode } from './error-status.ts';
import type { GeminiGenerateContentErrorResponse, GeminiGenerateContentStreamEvent } from './index.ts';
import type { DecodedProtocolError } from '../common/error.ts';
import { isJsonObject } from '../common/json.ts';
import type { BufferedHttpBody } from '../common/request-body.ts';

// Official Google GenAI SDKs treat a GenerateContent chunk as an error only
// when `error` is a non-null object; relays may emit `"error": null` alongside
// ordinary candidate payloads.
// https://github.com/googleapis/js-genai/blob/97eabfecdbaf7765eb15cf727253965044ae79ff/src/_api_client.ts#L1151-L1157
// https://github.com/googleapis/go-genai/blob/ecccb17b76e7569a3e2fd2e9fc2e7cc5c689854d/api_client.go#L511-L519
export const isGeminiGenerateContentErrorEvent = (
  event: GeminiGenerateContentStreamEvent,
): event is GeminiGenerateContentErrorResponse =>
  'error' in event && isJsonObject(event.error);

export const isGeminiGenerateContentErrorResponse = (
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
export const unwrapGeminiGenerateContentErrorResponse = (
  value: unknown,
): GeminiGenerateContentErrorResponse | undefined => {
  const candidate = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return isGeminiGenerateContentErrorResponse(candidate) ? candidate : undefined;
};

export const decodeGeminiGenerateContentError = (
  body: BufferedHttpBody,
): DecodedProtocolError<GeminiGenerateContentErrorResponse> | null => {
  if (body.kind !== 'json') return null;
  const unwrapped = unwrapGeminiGenerateContentErrorResponse(body.value);
  if (unwrapped === undefined) return null;
  return {
    error: unwrapped,
    httpStatus: googleRpcHttpStatusCode(unwrapped.error.code),
  };
};

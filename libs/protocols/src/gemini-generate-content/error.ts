import type { DecodedProtocolError, GoogleRpcErrorResponse } from '../common/error.ts';
import type { BufferedHttpBody } from '../common/request-body.ts';
import type { GeminiGenerateContentStreamEvent } from './index.ts';
import { isJsonNumber, isJsonObject } from '@floway-dev/json-shared';

// Official Google GenAI SDKs treat a GenerateContent chunk as an error only
// when `error` is a non-null object; relays may emit `"error": null` alongside
// ordinary candidate payloads.
// https://github.com/googleapis/js-genai/blob/97eabfecdbaf7765eb15cf727253965044ae79ff/src/_api_client.ts#L1151-L1157
// https://github.com/googleapis/go-genai/blob/ecccb17b76e7569a3e2fd2e9fc2e7cc5c689854d/api_client.go#L511-L519
export const isGeminiGenerateContentErrorEvent = (
  event: GeminiGenerateContentStreamEvent,
): event is GoogleRpcErrorResponse =>
  'error' in event && isJsonObject(event.error);

const isGeminiGenerateContentErrorResponse = (
  value: unknown,
): value is GoogleRpcErrorResponse => {
  if (!isJsonObject(value)) return false;
  const error = value.error;
  if (!isJsonObject(error)) return false;
  return isJsonNumber(error.code)
    && typeof error.message === 'string'
    && typeof error.status === 'string';
};

// `:streamGenerateContent` returns non-2xx errors wrapped in a single-element JSON array.
// https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
export const decodeGeminiGenerateContentError = (
  body: BufferedHttpBody,
): DecodedProtocolError<GoogleRpcErrorResponse> | null => {
  if (body.kind !== 'json') return null;
  const candidate = Array.isArray(body.value) && body.value.length === 1 ? body.value[0] : body.value;
  if (!isGeminiGenerateContentErrorResponse(candidate)) return null;
  return { error: candidate };
};

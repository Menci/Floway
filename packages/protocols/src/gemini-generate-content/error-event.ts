import type { GeminiGenerateContentErrorResponse, GeminiGenerateContentStreamEvent } from './index.ts';
import { isJsonObject } from '../common/json.ts';

// Official Google GenAI SDKs treat a GenerateContent chunk as an error only
// when `error` is a non-null object; relays may emit `"error": null` alongside
// ordinary candidate payloads.
// https://github.com/googleapis/js-genai/blob/97eabfecdbaf7765eb15cf727253965044ae79ff/src/_api_client.ts#L1151-L1157
// https://github.com/googleapis/go-genai/blob/ecccb17b76e7569a3e2fd2e9fc2e7cc5c689854d/api_client.go#L511-L519
export const isGeminiGenerateContentErrorEvent = (
  event: GeminiGenerateContentStreamEvent,
): event is GeminiGenerateContentErrorResponse =>
  'error' in event && isJsonObject(event.error);

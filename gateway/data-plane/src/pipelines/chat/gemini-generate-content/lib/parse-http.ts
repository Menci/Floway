import { isJsonObject } from '@floway-dev/json-shared';
import { type InboundHttpRequestBody } from '@floway-dev/protocols/common';

// The Gemini generateContent wire API encodes both the model id and the action
// in one path segment (e.g. `/v1beta/models/gemini-2.5-pro:streamGenerateContent`,
// tolerating a leading `models/` prefix as Google SDKs send it).
export const parseGeminiGenerateContentUrl = (urlString: string) => {
  let pathname: string;
  try {
    pathname = new URL(urlString, 'http://localhost').pathname;
  } catch {
    return { ok: false as const, status: 404, message: 'Missing Gemini model action.' };
  }

  const marker = '/models/';
  const markerIndex = pathname.indexOf(marker);
  if (markerIndex < 0) {
    return { ok: false as const, status: 404, message: 'Missing Gemini model action.' };
  }

  const rawSegment = pathname.slice(markerIndex + marker.length);
  if (rawSegment.length === 0) {
    return { ok: false as const, status: 404, message: 'Missing Gemini model action.' };
  }

  let modelAction: string;
  try {
    modelAction = decodeURIComponent(rawSegment);
  } catch {
    modelAction = rawSegment;
  }

  const separator = modelAction.lastIndexOf(':');
  if (separator <= 0 || separator === modelAction.length - 1) {
    return { ok: false as const, status: 404, message: `Unknown Gemini model action: ${modelAction}` };
  }

  const model = modelAction.slice(0, separator).replace(/^models\//, '');
  if (model.length === 0) {
    return { ok: false as const, status: 404, message: `Unknown Gemini model action: ${modelAction}` };
  }

  return {
    ok: true as const,
    value: {
      model,
      action: modelAction.slice(separator + 1),
    },
  };
};

export const parseGeminiJsonObjectBody = (rawBody: InboundHttpRequestBody) => {
  if (rawBody.kind !== 'json') {
    return { ok: false as const, message: 'Gemini generateContent request body must be valid JSON.' };
  }
  if (!isJsonObject(rawBody.value)) {
    return { ok: false as const, message: 'Gemini generateContent request body must be a JSON object.' };
  }
  return { ok: true as const, value: rawBody.value };
};

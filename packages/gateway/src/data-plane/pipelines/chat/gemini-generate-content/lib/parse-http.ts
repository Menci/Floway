import { isJsonObject } from '@floway-dev/protocols/common';
import type { HttpRequestBody } from '@floway-dev/upstream';

export interface GeminiModelAction {
  readonly model: string;
  readonly action: string;
}

export type ParsedGeminiModelAction =
  | { readonly ok: true; readonly value: GeminiModelAction }
  | { readonly ok: false; readonly status: number; readonly message: string };

// The Gemini generateContent wire API encodes both the model id and the action
// in one path segment (e.g. `/v1beta/models/gemini-2.5-pro:streamGenerateContent`,
// tolerating a leading `models/` prefix as Google SDKs send it).
export const parseGeminiGenerateContentUrl = (urlString: string): ParsedGeminiModelAction => {
  let pathname: string;
  try {
    pathname = new URL(urlString, 'http://localhost').pathname;
  } catch {
    return { ok: false, status: 404, message: 'Missing Gemini model action.' };
  }

  const marker = '/models/';
  const markerIndex = pathname.indexOf(marker);
  if (markerIndex < 0) {
    return { ok: false, status: 404, message: 'Missing Gemini model action.' };
  }

  const rawSegment = pathname.slice(markerIndex + marker.length);
  if (rawSegment.length === 0) {
    return { ok: false, status: 404, message: 'Missing Gemini model action.' };
  }

  let modelAction: string;
  try {
    modelAction = decodeURIComponent(rawSegment);
  } catch {
    modelAction = rawSegment;
  }

  const separator = modelAction.lastIndexOf(':');
  if (separator <= 0 || separator === modelAction.length - 1) {
    return { ok: false, status: 404, message: `Unknown Gemini model action: ${modelAction}` };
  }

  const model = modelAction.slice(0, separator).replace(/^models\//, '');
  if (model.length === 0) {
    return { ok: false, status: 404, message: `Unknown Gemini model action: ${modelAction}` };
  }

  return {
    ok: true,
    value: {
      model,
      action: modelAction.slice(separator + 1),
    },
  };
};

export const parseGeminiJsonObjectBody = (
  rawBody: HttpRequestBody,
): { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string } => {
  if (rawBody.kind !== 'json') {
    return { ok: false, message: 'Gemini generateContent request body must be valid JSON.' };
  }
  if (!isJsonObject(rawBody.value)) {
    return { ok: false, message: 'Gemini generateContent request body must be a JSON object.' };
  }
  return { ok: true, value: rawBody.value };
};

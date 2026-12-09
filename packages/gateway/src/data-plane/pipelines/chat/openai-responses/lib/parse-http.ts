import { openaiResponsesInputErrorBody } from './encode-http.ts';
import {
  isJsonObject,
  type HttpRequestBody,
  type OpenAIErrorBody,
} from '@floway-dev/protocols/common';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';

export type ParsedOpenAIResponsesRequestBody =
  | { readonly ok: true; readonly modelId: string; readonly payload: CanonicalOpenAIResponsesPayload }
  | { readonly ok: false; readonly error: OpenAIErrorBody };

// Validates a pre-parsed inbound HTTP OpenAI Responses JSON body and
// canonicalizes shorthand EasyInputMessage entries while splitting out `model`.
export const parseOpenAIResponsesJsonBody = (
  body: HttpRequestBody,
): ParsedOpenAIResponsesRequestBody => {
  if (body.kind !== 'json' || !isJsonObject(body.value)) {
    return {
      ok: false,
      error: openaiResponsesInputErrorBody({
        message: body.kind === 'text' || body.kind === 'multipart'
          ? 'OpenAI Responses request body must be valid JSON.'
          : 'OpenAI Responses request body must be a JSON object.',
        param: null,
        code: 'invalid_json',
      }),
    };
  }
  const canonical = canonicalizeOpenAIResponsesPayload(body.value);
  if ('error' in canonical) {
    return {
      ok: false,
      error: openaiResponsesInputErrorBody(canonical.error),
    };
  }
  return { ok: true, modelId: canonical.model, payload: canonical.payload };
};

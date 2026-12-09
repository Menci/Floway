import { openaiResponsesInputError } from '../space.ts';
import { isJsonObject, type HttpRequestBody } from '@floway-dev/protocols/common';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamError } from '@floway-dev/upstream';

export type ParsedOpenAIResponsesRequestBody =
  | { readonly ok: true; readonly modelId: string; readonly payload: CanonicalOpenAIResponsesPayload }
  | { readonly ok: false; readonly error: UpstreamError };

// Validates a pre-parsed inbound HTTP OpenAI Responses JSON body and
// canonicalizes shorthand EasyInputMessage entries while splitting out `model`.
export const parseOpenAIResponsesJsonBody = (
  body: HttpRequestBody,
): ParsedOpenAIResponsesRequestBody => {
  if (body.kind !== 'json' || !isJsonObject(body.value)) {
    return {
      ok: false,
      error: openaiResponsesInputError({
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
      error: openaiResponsesInputError(canonical.error),
    };
  }
  return { ok: true, modelId: canonical.model, payload: canonical.payload };
};

import { openaiResponsesInputProtocolError } from '../space.ts';
import { isJsonObject, type HttpRequestBody } from '@floway-dev/protocols/common';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolError } from '@floway-dev/upstream';

export type ParsedOpenAIResponsesRequestBody =
  | { readonly ok: true; readonly payload: CanonicalOpenAIResponsesPayload }
  | { readonly ok: false; readonly error: ProtocolError };

// Validates a pre-parsed inbound HTTP OpenAI Responses JSON body and
// canonicalizes shorthand EasyInputMessage entries.
export const parseOpenAIResponsesJsonBody = (
  body: HttpRequestBody,
): ParsedOpenAIResponsesRequestBody => {
  if (body.kind !== 'json' || !isJsonObject(body.value)) {
    return {
      ok: false,
      error: openaiResponsesInputProtocolError({
        message: body.kind === 'text' || body.kind === 'multipart'
          ? 'OpenAI Responses request body must be valid JSON.'
          : 'OpenAI Responses request body must be a JSON object.',
        param: null,
        code: 'invalid_json',
      }),
    };
  }
  const canonical = canonicalizeOpenAIResponsesPayload(body.value);
  if (!('input' in canonical)) {
    return {
      ok: false,
      error: openaiResponsesInputProtocolError(canonical.error),
    };
  }
  return { ok: true, payload: canonical };
};

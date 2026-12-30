import type { InboundHttpRequestBody } from '../../../common/index.ts';
import { openaiResponsesInputErrorBody } from './errors.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalizeOpenAIResponsesOptions,
} from '@floway-dev/protocols/openai-responses';

// Validates a pre-parsed inbound HTTP OpenAI Responses JSON body and
// canonicalizes shorthand EasyInputMessage entries while splitting out `model`.
export const parseOpenAIResponsesJsonBody = (
  body: InboundHttpRequestBody,
  options?: CanonicalizeOpenAIResponsesOptions,
) => {
  if (body.kind !== 'json' || !isJsonObject(body.value)) {
    return {
      ok: false as const,
      error: openaiResponsesInputErrorBody({
        message: body.kind === 'invalid-json' || body.kind === 'invalid-multipart' || body.kind === 'multipart'
          ? 'OpenAI Responses request body must be valid JSON.'
          : 'OpenAI Responses request body must be a JSON object.',
        param: null,
        code: 'invalid_json',
      }),
    };
  }
  const canonical = canonicalizeOpenAIResponsesPayload(body.value, options);
  if ('error' in canonical) {
    return {
      ok: false as const,
      error: openaiResponsesInputErrorBody(canonical.error),
    };
  }
  return { ok: true as const, modelId: canonical.model, payload: canonical.payload };
};

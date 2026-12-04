import { openaiResponsesHttpSpace, openaiResponsesInputProtocolError } from './facts.ts';
import { required } from '@floway-dev/pipeline';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolError } from '@floway-dev/upstream';

const utf8Decoder = new TextDecoder();

export type ParsedOpenAIResponsesRequestBody =
  | { readonly ok: true; readonly payload: CanonicalOpenAIResponsesPayload }
  | { readonly ok: false; readonly error: ProtocolError };

// Parses an inbound HTTP OpenAI Responses JSON body with standard `JSON.parse`
// and canonicalizes shorthand EasyInputMessage entries.
export const parseOpenAIResponsesJsonBody = (
  body: Uint8Array | null,
): ParsedOpenAIResponsesRequestBody => {
  if (body === null || body.byteLength === 0) {
    return {
      ok: false,
      error: openaiResponsesInputProtocolError({
        message: 'OpenAI Responses request body must be a JSON object.',
        param: null,
        code: 'invalid_json',
      }),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(body)) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: openaiResponsesInputProtocolError({
        message: `OpenAI Responses request body must be valid JSON: ${detail}`,
        param: null,
        code: 'invalid_json',
      }),
    };
  }
  const canonical = canonicalizeOpenAIResponsesPayload(parsed);
  if (!('input' in canonical)) {
    return {
      ok: false,
      error: openaiResponsesInputProtocolError(canonical.error),
    };
  }
  return { ok: true, payload: canonical };
};

export const parseOpenAIResponsesHttpStage = openaiResponsesHttpSpace.defineStage({
  name: 'openai-responses:parse-http',
  through: {
    request: {
      needs: {
        'http.url': required,
        'http.method': required,
        'http.body': required,
      },
      consumes: ['http.url', 'http.method', 'http.body'],
      provides: {
        modelId: required,
        payload: required,
        delivery: required,
      },
    },
  },
  return: {
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (facts, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': body,
      ...rest
    } = facts;

    const parsed = parseOpenAIResponsesJsonBody(body);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'http.status': parsed.error.status ?? 400,
        'http.headers': parsed.error.headers ?? [['content-type', 'application/json']],
        'http.body': parsed.error.body,
      };
    }

    const { payload } = parsed;
    const wantsStream = payload.stream === true;
    const createdAt = Math.floor(scope.services.startedAt / 1000);
    scope.services.dump?.requestedModel(payload.model);
    scope.services.dump?.setWantsStream(wantsStream);

    return await scope.next({
      ...rest,
      modelId: payload.model,
      payload,
      delivery: {
        stream: wantsStream,
        createdAt,
      },
    });
  },
});

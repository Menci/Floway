import { openaiResponsesInputProtocolError } from './space.ts';
import { gatewayHttpSpaces } from '../../common/space.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { HttpRequestBody, ProtocolError } from '@floway-dev/upstream';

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

export const parseOpenAIResponsesHttpStage = gatewayHttpSpaces.openaiResponses.stage.step({
  name: 'openai-responses:parse-http',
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
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': body,
      ...rest
    } = req;

    const parsed = parseOpenAIResponsesJsonBody(body);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: parsed.error.status ?? 400,
          headers: parsed.error.headers ?? [['content-type', 'application/json']],
        },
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

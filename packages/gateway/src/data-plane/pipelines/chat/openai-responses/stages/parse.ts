import {
  jsonHttpResponse,
  localHttpHead,
  openaiInternalErrorPayload,
} from '../../../common/lib/errors.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import { toInternalDebugError } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const parseOpenAIResponses = defineStage({
  name: 'openaiResponses.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        delivery: required<ChatDelivery>(),
        requestedModel: required<string>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  execute(facts, scope) {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': body,
      'serve.startedAt': startedAt,
      ...rest
    } = facts;

    const parsed = parseJsonRequestBody(body);
    if (!parsed.ok) {
      scope.services.dump?.failed(parsed.error);
      return Promise.resolve({
        http: jsonHttpResponse(localHttpHead(502), openaiInternalErrorPayload(toInternalDebugError(parsed.error))),
      });
    }

    const payload = canonicalizeOpenAIResponsesPayload(parsed.value);
    if (!('input' in payload)) {
      scope.services.dump?.error('gateway');
      const { message, param, code } = payload.error;
      return Promise.resolve({
        http: jsonHttpResponse(localHttpHead(400), {
          error: {
            message,
            type: 'invalid_request_error',
            param: param ?? 'input',
            code: code ?? null,
          },
        }),
      });
    }

    scope.services.dump?.requestedModel(payload.model);
    return scope.next({
      ...rest,
      payload,
      delivery: {
        stream: payload.stream === true,
        createdAt: Math.floor(startedAt / 1000),
      },
      requestedModel: payload.model,
    });
  },
});

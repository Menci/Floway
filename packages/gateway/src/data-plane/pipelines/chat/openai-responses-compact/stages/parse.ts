import {
  jsonHttpResponse,
  localHttpHead,
  openaiInternalErrorPayload,
} from '../../../common/lib/errors.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import type { ChatDelivery } from '../../common/facts.ts';
import { openaiResponsesCompactSpace } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesCompactPayload,
} from '@floway-dev/protocols/openai-responses';
import { toInternalDebugError } from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const parseOpenAIResponsesCompact = defineStage({
  name: 'openaiResponsesCompact.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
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
  async execute(facts, scope) {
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
      return {
        http: jsonHttpResponse(localHttpHead(502), openaiInternalErrorPayload(toInternalDebugError(parsed.error))),
      };
    }

    const payload = canonicalizeOpenAIResponsesPayload(parsed.value);
    if (!('input' in payload)) {
      scope.services.dump?.error('gateway');
      const { message, param, code } = payload.error;
      return {
        http: jsonHttpResponse(localHttpHead(400), {
          error: {
            message,
            type: 'invalid_request_error',
            param: param ?? 'input',
            code: code ?? null,
          },
        }),
      };
    }

    scope.services.dump?.requestedModel(payload.model);
    return await scope.next({
      ...rest,
      payload,
      delivery: {
        stream: false,
        createdAt: Math.floor(startedAt / 1000),
      },
      requestedModel: payload.model,
    });
  },
});

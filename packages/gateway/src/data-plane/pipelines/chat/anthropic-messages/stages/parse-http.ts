import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import {
  chatOperationFacts,
  type AnthropicMessagesDelivery,
} from '../../common/facts.ts';
import { parseAnthropicHttpPayload } from '../lib/request-shaping.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesRequestPayload } from '@floway-dev/upstream';

const badRequestResponse = (message: string, param?: string): HttpResponseFact => ({
  status: 400,
  headers: [['content-type', 'application/json']],
  body: encodeUtf8(JSON.stringify({
    error: {
      message,
      type: 'invalid_request_error',
      ...(param !== undefined ? { param } : {}),
    },
  })),
  startedAt: performance.now(),
});

export const parseAnthropicMessagesHttpStage = chatOperationFacts<
  'anthropicMessages',
  AnthropicMessagesDelivery
>().defineStage({
  name: 'anthropic-messages:parse-http',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
        requestedModel: required<string>(),
        payload: required<AnthropicMessagesRequestPayload>(),
        delivery: required<AnthropicMessagesDelivery>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  execute: async (facts, scope) => {
    const parsed = parseAnthropicHttpPayload(facts['http.body'], facts['http.headers']);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return { http: badRequestResponse(parsed.message, parsed.param) };
    }

    const wantsStream = parsed.payload.body.stream === true;
    scope.services.dump?.setWantsStream(wantsStream);
    scope.services.dump?.requestedModel(parsed.payload.body.model);

    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': _body,
      'serve.startedAt': _startedAt,
      ...forward
    } = facts;
    return await scope.next({
      ...forward,
      'http.headers': parsed.strippedHeaders,
      requestedModel: parsed.payload.body.model,
      payload: {
        ...parsed.payload,
        body: {
          ...parsed.payload.body,
          stream: true,
        },
      },
      delivery: { stream: wantsStream },
    });
  },
});

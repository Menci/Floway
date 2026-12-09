import { jsonErrorHttpResponse, type GatewayServices } from '../../../common/index.ts';
import { parseAnthropicMessagesHttpBody } from '../lib/parse-http.ts';
import {
  defineStep,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { HttpRequestBody, SseWritableFrame } from '@floway-dev/protocols/common';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

export const parseAnthropicMessagesHttpStage = defineStep({
  name: 'gateway:anthropic-messages:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.headers': required<HttpHeaders>(),
      'inbound.http.body': required<HttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      'inbound.http.headers': required<HttpHeaders>(),
      delivery: required<{ readonly stream: boolean }>(),
      modelId: required<string>(),
      payload: required<AnthropicMessagesPayload>(),
      anthropicBeta: required<readonly string[]>(),
    },
  },
  shortCircuit: {
    'inbound.http.head': required<HttpResponseHead>(),
    'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
  },
  execute: async (req, scope) => {
    const {
      'inbound.http.url': _url,
      'inbound.http.method': _method,
      'inbound.http.body': rawBody,
      'inbound.http.headers': rawHeaders,
      ...rest
    } = req;

    const parsed = parseAnthropicMessagesHttpBody(rawBody, rawHeaders);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(parsed.status, parsed.body);
    }

    return await scope.next({
      ...rest,
      'inbound.http.headers': parsed.headers,
      delivery: { stream: parsed.stream },
      modelId: parsed.modelId,
      payload: parsed.payload,
      anthropicBeta: parsed.anthropicBeta,
    });
  },
});

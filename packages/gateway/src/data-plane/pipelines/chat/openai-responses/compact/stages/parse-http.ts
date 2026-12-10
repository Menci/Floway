import { jsonErrorHttpResponse, type GatewayServices } from '../../../../common/index.ts';
import { parseOpenAIResponsesJsonBody } from '../../lib/parse-http.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { HttpRequestBody, SseWritableFrame } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

export const parseOpenAIResponsesCompactHttpStage = defineStep({
  name: 'gateway:openai-responses-compact:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.body': required<HttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      modelId: required<string>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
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
      'inbound.http.body': body,
      ...rest
    } = req;

    const parsed = parseOpenAIResponsesJsonBody(body);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(400, parsed.error);
    }

    scope.services.dump?.setWantsStream(false);

    return await scope.next({
      ...rest,
      modelId: parsed.modelId,
      payload: parsed.payload,
    });
  },
});

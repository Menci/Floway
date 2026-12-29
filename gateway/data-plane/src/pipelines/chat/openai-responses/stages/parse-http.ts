import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
} from '../../../common/index.ts';
import { parseOpenAIResponsesJsonBody } from '../lib/parse-http.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { InboundHttpRequestBody } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { OpenAIResponsesAction } from '@floway-dev/upstream';

export const parseOpenAIResponsesHttpStage = defineStep({
  name: 'gateway:openai-responses:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.body': required<InboundHttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      modelId: required<string>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      stream: required<boolean>(),
      action: required<OpenAIResponsesAction>(),
    },
  },
  shortCircuit: {
    'inbound.http.response': required<InboundHttpResponseValue>(),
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

    const { modelId, payload } = parsed;

    return await scope.next({
      ...rest,
      modelId,
      payload,
      stream: payload.stream === true,
      action: 'generate',
    });
  },
});

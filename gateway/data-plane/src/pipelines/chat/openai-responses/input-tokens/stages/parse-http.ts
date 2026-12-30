import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpRequestBody,
  type InboundHttpResponseValue,
} from '../../../../common/index.ts';
import { parseOpenAIResponsesJsonBody } from '../../lib/parse-http.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export const parseOpenAIResponsesInputTokensHttpStage = defineStep({
  name: 'gateway:openai-responses-input-tokens:parse-http',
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

    const parsed = parseOpenAIResponsesJsonBody(body, { allowOmittedInput: true });
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(400, parsed.error);
    }

    return await scope.next({
      ...rest,
      modelId: parsed.modelId,
      payload: parsed.payload,
    });
  },
});

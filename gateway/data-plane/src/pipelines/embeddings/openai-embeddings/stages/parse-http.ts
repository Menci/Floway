import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
  type InboundHttpRequestBody,
} from '../../../common/index.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import { defineStep, required, service } from '@floway-dev/pipeline';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';

export const parseOpenAIEmbeddingsHttpStage = defineStep({
  name: 'gateway:openai-embeddings:parse-http',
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
      payload: required<OpenAIEmbeddingsPayload>(),
    },
  },
  shortCircuit: {
    'inbound.http.response': required<InboundHttpResponseValue>(),
  },
  execute: async (req, scope) => {
    const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(400, openaiErrorBody(message));
    };

    if (rawBody.kind !== 'json') {
      return invalid('OpenAI Embeddings request body must be valid JSON.');
    }
    if (!isJsonObject(rawBody.value)) {
      return invalid('OpenAI Embeddings request body must be an object.');
    }
    const body = rawBody.value;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return invalid('OpenAI Embeddings request body must include a model string.');
    }
    const { model, ...payloadRest } = body;
    return await scope.next({
      ...rest,
      modelId: model,
      payload: payloadRest,
    });
  },
});

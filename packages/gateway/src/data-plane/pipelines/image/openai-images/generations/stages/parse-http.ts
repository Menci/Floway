import { jsonErrorHttpResponse, type GatewayServices } from '../../../../common/index.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import {
  isJsonObject,
  openaiErrorBody,
  type HttpRequestBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

export const parseOpenAIImagesGenerationsHttpStage = defineStep({
  name: 'gateway:openai-images-generations:parse-http',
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
      payload: required<OpenAIImagesGenerationsPayload>(),
    },
  },
  shortCircuit: {
    'inbound.http.head': required<HttpResponseHead>(),
    'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
  },
  execute: async (req, scope) => {
    const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(400, openaiErrorBody(message, 'api_error'));
    };

    if (rawBody.kind !== 'json') {
      return invalid('OpenAI Images Generations request body must be valid JSON.');
    }
    if (!isJsonObject(rawBody.value)) {
      return invalid('OpenAI Images Generations request body must be an object.');
    }
    const body = rawBody.value;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return invalid('OpenAI Images Generations request body must include a model string.');
    }
    const { model, ...payloadRest } = body;
    if (body.stream === true) {
      scope.services.dump?.setWantsStream(true);
    }
    return await scope.next({
      ...rest,
      modelId: model,
      payload: payloadRest as OpenAIImagesGenerationsPayload,
    });
  },
});

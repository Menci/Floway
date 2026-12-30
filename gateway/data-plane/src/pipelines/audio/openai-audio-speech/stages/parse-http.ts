import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpRequestBody,
  type InboundHttpResponseValue,
} from '../../../common/index.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import { defineStep, required, service } from '@floway-dev/pipeline';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import type { OpenAIAudioSpeechPayload } from '@floway-dev/protocols/openai-audio';

export const parseOpenAIAudioSpeechHttpStage = defineStep({
  name: 'gateway:openai-audio-speech:parse-http',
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
      payload: required<OpenAIAudioSpeechPayload>(),
      stream: required<boolean>(),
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
      return invalid('OpenAI Audio Speech request body must be valid JSON.');
    }
    if (!isJsonObject(rawBody.value)) {
      return invalid('OpenAI Audio Speech request body must be an object.');
    }
    const body = rawBody.value;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return invalid('OpenAI Audio Speech request body must include a model string.');
    }
    if (typeof body.input !== 'string') {
      return invalid('OpenAI Audio Speech request body must include an input string.');
    }

    const { model, ...payloadRest } = body;
    return await scope.next({
      ...rest,
      modelId: model,
      payload: payloadRest as OpenAIAudioSpeechPayload,
      stream: body.stream_format === 'sse',
    });
  },
});

import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
  type InboundHttpRequestBody,
} from '../../../common/index.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import { defineStep, required, service } from '@floway-dev/pipeline';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';

export const parseOpenAICompletionsHttpStage = defineStep({
  name: 'gateway:openai-completions:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.body': required<InboundHttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      includeUsage: required<boolean>(),
      modelId: required<string>(),
      payload: required<OpenAICompletionsPayload>(),
      stream: required<boolean>(),
    },
  },
  shortCircuit: {
    'inbound.http.response': required<InboundHttpResponseValue>(),
  },
  execute: async (req, scope) => {
    const {
      'inbound.http.url': _url,
      'inbound.http.method': _method,
      'inbound.http.body': rawBody,
      ...rest
    } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(400, openaiErrorBody(message));
    };

    if (rawBody.kind !== 'json') {
      return invalid('OpenAI Completions request body must be valid JSON.');
    }
    if (!isJsonObject(rawBody.value)) {
      return invalid('OpenAI Completions request body must be an object.');
    }
    const body = rawBody.value;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return invalid('OpenAI Completions request body must include a model string.');
    }
    const { model, ...bodyWithoutModel } = body;
    const streamOptions = bodyWithoutModel.stream_options as { include_usage?: unknown } | null | undefined;

    return await scope.next({
      ...rest,
      includeUsage: streamOptions?.include_usage === true,
      modelId: model,
      payload: bodyWithoutModel,
      stream: bodyWithoutModel.stream === true,
    });
  },
});

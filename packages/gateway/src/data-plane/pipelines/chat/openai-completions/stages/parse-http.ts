import { jsonErrorHttpResponse, type GatewayServices } from '../../../common/index.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import {
  isJsonObject,
  openaiErrorBody,
  type HttpRequestBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

export const parseOpenAICompletionsHttpStage = defineStep({
  name: 'gateway:openai-completions:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.body': required<HttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      delivery: required<{ readonly includeUsageChunk: boolean }>(),
      modelId: required<string>(),
      payload: required<OpenAICompletionsPayload>(),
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

    const wantsStream = bodyWithoutModel.stream === true;
    const streamOptions = bodyWithoutModel.stream_options as { include_usage?: unknown } | null | undefined;
    const includeUsageChunk = streamOptions?.include_usage === true;

    // For streaming requests, force `stream_options.include_usage: true` upstream
    // so billing always receives the usage chunk while preserving sibling keys;
    // `encode-http` strips the usage-only chunk when the client omitted it.
    const payload: OpenAICompletionsPayload = wantsStream
      ? {
          ...bodyWithoutModel,
          stream_options: { ...(streamOptions ?? {}), include_usage: true },
        }
      : bodyWithoutModel;

    return await scope.next({
      ...rest,
      delivery: { includeUsageChunk },
      modelId: model,
      payload,
    });
  },
});

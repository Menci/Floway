import { jsonErrorHttpResponse, type GatewayServices } from '../../../common/index.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import {
  isJsonObject,
  openaiErrorBody,
  type HttpRequestBody,
  type OpenAIErrorExtra,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

const badRequestResponse = (
  message: string,
  extra?: OpenAIErrorExtra,
) => jsonErrorHttpResponse(400, openaiErrorBody(message, 'invalid_request_error', extra));

export const parseOpenAIChatCompletionsHttpStage = defineStep({
  name: 'gateway:openai-chat-completions:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.body': required<HttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      delivery: required<{ readonly stream: boolean; readonly includeUsageChunk: boolean }>(),
      modelId: required<string>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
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

    if (rawBody.kind !== 'json') {
      scope.services.dump?.error('gateway');
      return badRequestResponse('OpenAI Chat Completions request body must be valid JSON.');
    }

    const parsed = rawBody.value;
    if (!isJsonObject(parsed)) {
      scope.services.dump?.error('gateway');
      return badRequestResponse('OpenAI Chat Completions request body must be an object.');
    }

    const nullableField = parsed.prompt_cache_options === null
      ? 'prompt_cache_options'
      : parsed.user === null
        ? 'user'
        : undefined;
    if (nullableField !== undefined) {
      scope.services.dump?.error('gateway');
      return badRequestResponse(
        `Invalid '${nullableField}': expected ${nullableField === 'user' ? 'a string' : 'an object'} when present.`,
        { param: nullableField, code: null },
      );
    }

    if (typeof parsed.model !== 'string' || parsed.model.length === 0) {
      scope.services.dump?.error('gateway');
      return badRequestResponse('OpenAI Chat Completions request body must include a model string.');
    }

    const { model: modelId, ...bodyWithoutModel } = parsed;
    const payload = bodyWithoutModel as unknown as OpenAIChatCompletionsPayloadEx;

    return await scope.next({
      ...rest,
      delivery: {
        stream: payload.stream === true,
        includeUsageChunk: payload.stream_options?.include_usage === true,
      },
      modelId,
      payload,
    });
  },
});

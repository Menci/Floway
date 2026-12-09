import {
  gatewayHttpSpaces,
  openaiApiErrorPayload,
  type OpenAIApiErrorExtra,
} from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

const badRequestResponse = (
  message: string,
  extra?: OpenAIApiErrorExtra,
) => ({
  'http.head': {
    status: 400,
    headers: [['content-type', 'application/json']] as const,
  },
  'http.body': {
    kind: 'json' as const,
    value: openaiApiErrorPayload(message, 'invalid_request_error', extra),
  },
});

export const parseOpenAIChatCompletionsHttpStage = gatewayHttpSpaces.openaiChatCompletions.stage.step({
  name: 'gateway:openai-chat-completions:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      delivery: required,
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': rawBody,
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

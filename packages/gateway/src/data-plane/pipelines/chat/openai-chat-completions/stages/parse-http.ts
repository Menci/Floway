import { gatewayHttpSpaces } from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import {
  isJsonObject,
  openaiErrorBody,
  type OpenAIErrorExtra,
} from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

const badRequestResponse = (
  message: string,
  extra?: OpenAIErrorExtra,
) => ({
  'inbound.http.head': {
    status: 400,
    headers: [['content-type', 'application/json']] as const,
  },
  'inbound.http.body': {
    kind: 'json' as const,
    value: openaiErrorBody(message, 'invalid_request_error', extra),
  },
});

export const parseOpenAIChatCompletionsHttpStage = gatewayHttpSpaces.openaiChatCompletions.stage.step({
  name: 'gateway:openai-chat-completions:parse-http',
  request: {
    needs: {
      'inbound.http.url': required,
      'inbound.http.method': required,
      'inbound.http.body': required,
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      delivery: required,
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'inbound.http.head': required,
    'inbound.http.body': required,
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

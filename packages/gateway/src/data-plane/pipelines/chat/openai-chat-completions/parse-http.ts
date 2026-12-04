import { openaiChatCompletionsFacts } from './encode-http.ts';
import { openaiApiErrorBytes } from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

const textDecoder = new TextDecoder();

export const parseOpenAIChatCompletionsHttpStage = openaiChatCompletionsFacts.defineStage({
  name: 'openai-chat-completions:parse-http',
  through: {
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
  },
  return: {
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (facts, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': rawBody,
      ...rest
    } = facts;

    if (rawBody === null || rawBody.byteLength === 0) {
      scope.services.dump?.error('gateway');
      return {
        'http.status': 400,
        'http.headers': [['content-type', 'application/json']],
        'http.body': openaiApiErrorBytes('OpenAI Chat Completions request body must be valid JSON.'),
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(textDecoder.decode(rawBody)) as unknown;
    } catch {
      scope.services.dump?.error('gateway');
      return {
        'http.status': 400,
        'http.headers': [['content-type', 'application/json']],
        'http.body': openaiApiErrorBytes('OpenAI Chat Completions request body must be valid JSON.'),
      };
    }

    if (!isJsonObject(parsed)) {
      scope.services.dump?.error('gateway');
      return {
        'http.status': 400,
        'http.headers': [['content-type', 'application/json']],
        'http.body': openaiApiErrorBytes('OpenAI Chat Completions request body must be an object.'),
      };
    }

    const payload = parsed as unknown as OpenAIChatCompletionsPayloadEx;
    const nullableField = payload.prompt_cache_options === null
      ? 'prompt_cache_options'
      : payload.user === null
        ? 'user'
        : undefined;
    if (nullableField !== undefined) {
      scope.services.dump?.error('gateway');
      return {
        'http.status': 400,
        'http.headers': [['content-type', 'application/json']],
        'http.body': openaiApiErrorBytes(
          `Invalid '${nullableField}': expected ${nullableField === 'user' ? 'a string' : 'an object'} when present.`,
          'invalid_request_error',
          { param: nullableField, code: null },
        ),
      };
    }

    if (typeof payload.model !== 'string' || payload.model.length === 0) {
      scope.services.dump?.error('gateway');
      return {
        'http.status': 400,
        'http.headers': [['content-type', 'application/json']],
        'http.body': openaiApiErrorBytes('OpenAI Chat Completions request body must include a model string.'),
      };
    }

    return await scope.next({
      ...rest,
      delivery: {
        stream: payload.stream === true,
        includeUsageChunk: payload.stream_options?.include_usage === true,
      },
      modelId: payload.model,
      payload,
    });
  },
});

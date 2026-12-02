import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { localErrorResponse } from '../../../common/lib/errors.ts';
import {
  chatOperationFacts,
  type OpenAIChatCompletionsDelivery,
} from '../../common/facts.ts';
import { openaiLocalProtocolError } from '../../common/lib/protocol-errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

export const parseOpenAIChatCompletionsStage = chatOperationFacts<
  'openaiChatCompletions',
  OpenAIChatCompletionsDelivery
>().defineStage({
  name: 'parse:openai-chat-completions',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        requestedModel: required<string>(),
        payload: required<OpenAIChatCompletionsPayloadEx>(),
        delivery: required<OpenAIChatCompletionsDelivery>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  execute: async (facts, scope) => {
    const rawBody = facts['http.body'];
    const parsed = parseJsonBytes(rawBody ?? new Uint8Array(0));
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(openaiLocalProtocolError(400, `Invalid JSON request body: ${parsed.message}`), 'openai');
    }
    if (!isJsonObject(parsed.value)) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(openaiLocalProtocolError(400, 'OpenAI Chat Completions request body must be an object.'), 'openai');
    }

    const payload = parsed.value as unknown as OpenAIChatCompletionsPayloadEx;
    const nullableField = payload.prompt_cache_options === null
      ? 'prompt_cache_options'
      : payload.user === null
        ? 'user'
        : undefined;
    if (nullableField !== undefined) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(openaiLocalProtocolError(
        400,
        `Invalid '${nullableField}': expected ${nullableField === 'user' ? 'a string' : 'an object'} when present.`,
        { param: nullableField, code: null },
      ), 'openai');
    }

    if (typeof payload.model !== 'string' || payload.model.length === 0) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(openaiLocalProtocolError(400, 'OpenAI Chat Completions request body must include a model string.', { param: 'model', code: null }), 'openai');
    }

    if (!Array.isArray(payload.messages)) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(openaiLocalProtocolError(400, 'OpenAI Chat Completions request body must include a messages array.', { param: 'messages', code: null }), 'openai');
    }

    const stream = payload.stream === true;
    const includeUsageChunk = payload.stream_options?.include_usage === true;

    scope.services.dump?.requestedModel(payload.model);
    scope.services.dump?.setWantsStream(stream);

    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': _body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;
    return await scope.next({
      ...rest,
      requestedModel: payload.model,
      payload,
      delivery: {
        stream,
        includeUsageChunk,
      },
    });
  },
});

import {
  jsonHttpResponse,
  localHttpHead,
  openaiInternalErrorPayload,
} from '../../../common/lib/errors.ts';
import { parseJsonObjectRequestBody } from '../../../common/lib/parse-body.ts';
import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { toInternalDebugError } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

const isOpenAIChatCompletionsPayload = (value: JsonObject): value is OpenAIChatCompletionsPayloadEx =>
  typeof value.model === 'string' && Array.isArray(value.messages);

export const parseOpenAIChatCompletions = defineStage({
  name: 'openaiChatCompletions.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        payload: required<OpenAIChatCompletionsPayloadEx>(),
        delivery: required<ChatDelivery>(),
        requestedModel: required<string>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  async execute(facts, scope) {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;
    const parsed = parseJsonObjectRequestBody(body);
    if (!parsed.ok) {
      scope.services.dump?.failed(parsed.error);
      return {
        http: jsonHttpResponse(localHttpHead(502), openaiInternalErrorPayload(toInternalDebugError(parsed.error))),
      };
    }

    const raw = parsed.value;
    const nullableField = raw.prompt_cache_options === null
      ? 'prompt_cache_options'
      : raw.user === null
        ? 'user'
        : undefined;
    if (nullableField !== undefined) {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(localHttpHead(400), {
          error: {
            message: `Invalid '${nullableField}': expected ${nullableField === 'user' ? 'a string' : 'an object'} when present.`,
            type: 'invalid_request_error',
            param: nullableField,
            code: null,
          },
        }),
      };
    }

    if (!isOpenAIChatCompletionsPayload(raw)) {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(localHttpHead(400), {
          error: {
            message: 'OpenAI Chat Completions request body must include model string and messages array.',
            type: 'invalid_request_error',
            param: typeof raw.model === 'string' ? 'messages' : 'model',
            code: null,
          },
        }),
      };
    }

    scope.services.dump?.requestedModel(raw.model);
    return await scope.next({
      ...rest,
      payload: raw,
      delivery: {
        stream: raw.stream === true,
        includeUsageChunk: raw.stream_options?.include_usage === true,
        expectedChoices: raw.n ?? 1,
      },
      requestedModel: raw.model,
    });
  },
});

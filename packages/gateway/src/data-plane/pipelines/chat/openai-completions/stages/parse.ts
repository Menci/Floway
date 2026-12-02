import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { localErrorResponse } from '../../../common/lib/errors.ts';
import {
  chatOperationFacts,
  type OpenAICompletionsDelivery,
} from '../../common/facts.ts';
import { openaiLocalProtocolError } from '../../common/lib/protocol-errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';

export const parseOpenAICompletionsStage = chatOperationFacts<
  'openaiCompletions',
  OpenAICompletionsDelivery
>().defineStage({
  name: 'parse:openai-completions',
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
        payload: required<OpenAICompletionsPayload>(),
        delivery: required<OpenAICompletionsDelivery>(),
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
    const parsed = parseJsonBytes(facts['http.body'] ?? new Uint8Array(0));
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(openaiLocalProtocolError(400, 'OpenAI Completions request body must be valid JSON.'), 'openai');
    }
    if (!isJsonObject(parsed.value)) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(openaiLocalProtocolError(400, 'OpenAI Completions request body must be an object.'), 'openai');
    }

    const body = parsed.value;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(openaiLocalProtocolError(400, 'OpenAI Completions request body must include a model string.'), 'openai');
    }

    const stream = body.stream === true;
    const includeUsageChunk = isJsonObject(body.stream_options) && body.stream_options.include_usage === true;

    scope.services.dump?.requestedModel(body.model);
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
      requestedModel: body.model,
      payload: body as OpenAICompletionsPayload,
      delivery: {
        stream,
        includeUsageChunk,
      },
    });
  },
});

import { gatewayOperationFacts } from '../../../common/facts.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { invalidRequestResponse } from '../../../common/lib/error-envelope.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';

export const openaiEmbeddingsParseStage = gatewayOperationFacts<'openaiEmbeddings'>().defineStage({
  name: 'parse:openai-embeddings',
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
        payload: required<OpenAIEmbeddingsPayload>(),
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
      return { http: invalidRequestResponse('OpenAI Embeddings request body must be valid JSON.') };
    }
    if (!isJsonObject(parsed.value)) {
      scope.services.dump?.error('gateway');
      return { http: invalidRequestResponse('OpenAI Embeddings request body must be an object.') };
    }
    const { model } = parsed.value;
    if (typeof model !== 'string' || model.length === 0) {
      scope.services.dump?.error('gateway');
      return { http: invalidRequestResponse('OpenAI Embeddings request body must include a model string.') };
    }

    scope.services.dump?.requestedModel(model);
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': _body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;
    return await scope.next({
      ...rest,
      requestedModel: model,
      payload: parsed.value as OpenAIEmbeddingsPayload,
    });
  },
});

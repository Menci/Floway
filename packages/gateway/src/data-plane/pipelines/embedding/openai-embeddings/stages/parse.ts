import { gatewayOperationFacts } from '../../../common/facts.ts';
import { encodeUtf8, parseJsonBytes } from '../../../common/lib/body-reader.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';

const invalidRequestResponse = (message: string): HttpResponseFact => ({
  status: 400,
  headers: [['content-type', 'application/json']],
  body: encodeUtf8(JSON.stringify({ error: { message, type: 'api_error' } })),
  startedAt: performance.now(),
});

export const openaiEmbeddingsParseStage = gatewayOperationFacts<'openaiEmbeddings'>().defineStage({
  name: 'openai-embeddings:parse',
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
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  execute: async (facts, scope) => {
    const parsed = parseJsonBytes(facts['http.body'] ?? new Uint8Array(0), { preserveRawNumbers: true });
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

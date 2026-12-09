import { gatewayHttpSpaces } from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject, openaiErrorBody } from '@floway-dev/protocols/common';

export const parseOpenAIEmbeddingsHttpStage = gatewayHttpSpaces.openaiEmbeddings.stage.step({
  name: 'gateway:openai-embeddings:parse-http',
  request: {
    needs: {
      'inbound.http.url': required,
      'inbound.http.method': required,
      'inbound.http.body': required,
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'inbound.http.head': required,
    'inbound.http.body': required,
  },
  execute: async (req, scope) => {
    const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'inbound.http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'inbound.http.body': { kind: 'json' as const, value: openaiErrorBody(message, 'api_error') },
      };
    };

    if (rawBody.kind !== 'json') {
      return invalid('OpenAI Embeddings request body must be valid JSON.');
    }
    if (!isJsonObject(rawBody.value)) {
      return invalid('OpenAI Embeddings request body must be an object.');
    }
    const body = rawBody.value;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return invalid('OpenAI Embeddings request body must include a model string.');
    }
    const { model, ...payloadRest } = body;
    return await scope.next({
      ...rest,
      modelId: model,
      payload: payloadRest,
    });
  },
});

import {
  gatewayHttpSpaces,
  openaiApiErrorPayload,
} from '../../../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';

export const parseOpenAIImagesGenerationsHttpStage = gatewayHttpSpaces.openaiImagesGenerations.stage.step({
  name: 'gateway:openai-images-generations:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'http.body': { kind: 'json' as const, value: openaiApiErrorPayload(message, 'api_error') },
      };
    };

    if (rawBody.kind !== 'json') {
      return invalid('OpenAI Images Generations request body must be valid JSON.');
    }
    if (!isJsonObject(rawBody.value)) {
      return invalid('OpenAI Images Generations request body must be an object.');
    }
    const body = rawBody.value;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return invalid('OpenAI Images Generations request body must include a model string.');
    }
    const { model, ...payloadRest } = body;
    if (body.stream === true) {
      scope.services.dump?.setWantsStream(true);
    }
    return await scope.next({
      ...rest,
      modelId: model,
      payload: payloadRest as OpenAIImagesGenerationsPayload,
    });
  },
});

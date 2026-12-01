import { gatewayFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';

const { defineStage } = gatewayFactsFor<'openaiImagesGenerations'>();

export const prepareOpenAIImagesGenerations = defineStage({
  name: 'openaiImagesGenerations.prepare',
  through: {
    request: {
      needs: {
        'serve.startedAt': required<number>(),
        payload: required<OpenAIImagesGenerationsPayload>(),
      },
      provides: {
        requestedModel: required<string>(),
      },
      consumes: ['serve.startedAt'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { 'serve.startedAt': _startedAt, ...rest } = facts;
    return await scope.next({
      ...rest,
      requestedModel: rest.payload.model,
    });
  },
});

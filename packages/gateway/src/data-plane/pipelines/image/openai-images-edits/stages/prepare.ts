import { gatewayFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';

const { defineStage } = gatewayFactsFor<'openaiImagesEdits'>();

export const prepareOpenAIImagesEdits = defineStage({
  name: 'openaiImagesEdits.prepare',
  through: {
    request: {
      needs: {
        'serve.startedAt': required<number>(),
      },
      provides: {},
      consumes: ['serve.startedAt'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { 'serve.startedAt': _startedAt, ...rest } = facts;
    return await scope.next(rest);
  },
});

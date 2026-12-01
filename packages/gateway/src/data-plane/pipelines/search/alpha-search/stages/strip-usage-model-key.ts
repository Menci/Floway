import { gatewayOperationFacts } from '../../../common/facts.ts';
import { optional } from '@floway-dev/pipeline';

// `alphaSearch` is non-billable and has no `computeUsage` stage; strip the
// provider boundary's optional `usageModelKey` so egress exits `{ http, outcome }`.
export const alphaSearchStripUsageModelKeyStage = gatewayOperationFacts<'alphaSearch'>().defineStage({
  name: 'alpha-search:strip-usage-model-key',
  through: {
    response: {
      needs: {
        usageModelKey: optional<string>(),
      },
      consumes: ['usageModelKey'],
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const { usageModelKey: _usageModelKey, ...rest } = back;
    return rest;
  },
});

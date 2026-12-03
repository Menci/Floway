import { gatewayOperationFacts } from '../../../common/facts.ts';
import { optional } from '@floway-dev/pipeline';

// Alpha search is non-billable, so egress strips any optional `usageModelKey`
// returned by provider pipelines without mounting a computeUsage stage.
export const alphaSearchStripUsageModelKeyStage = gatewayOperationFacts<'alphaSearch'>().defineStage({
  name: 'strip-usage-model-key:alpha-search',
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

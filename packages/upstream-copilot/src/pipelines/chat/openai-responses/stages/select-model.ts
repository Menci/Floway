import { rawModelFor } from '../../../../catalog.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiResponses'>();

export const selectModel = space.defineStage({
  name: 'copilot.openaiResponses.selectModel',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiResponses'>>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        'copilot.modelId': required<string>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    // OpenAI declines an unavailable Fast mode silently and reports the tier
    // it actually served; Copilot follows the same contract via `-fast` variants.
    // https://github.com/openai/codex/issues/32191
    const { id } = rawModelFor(facts.model, 'openaiResponses', {
      reasoningEffort: facts.payload.reasoning?.effort === 'none' ? undefined : facts.payload.reasoning?.effort ?? undefined,
      fast: isFastServiceTier(facts.payload.service_tier),
    });
    return await scope.next({ ...facts, 'copilot.modelId': id });
  },
});

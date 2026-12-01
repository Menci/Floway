import { rawModelFor } from '../../../../catalog.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiResponsesCompact'>();

export const selectModel = space.defineStage({
  name: 'copilot.openaiResponsesCompact.selectModel',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiResponsesCompact'>>(),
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
    const { id } = rawModelFor(facts.model, 'openaiResponses', {
      fast: isFastServiceTier(facts.payload.service_tier),
    });
    return await scope.next({ ...facts, 'copilot.modelId': id });
  },
});

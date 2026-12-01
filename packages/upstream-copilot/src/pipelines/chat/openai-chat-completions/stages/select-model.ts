import { rawModelFor } from '../../../../catalog.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiChatCompletions'>();

export const selectModel = space.defineStage({
  name: 'copilot.openaiChatCompletions.selectModel',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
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
    // No accelerated-lane hint on /chat/completions: Copilot accepts `service_tier`
    // only to ignore it and report `service_tier: "default"`, while billing the
    // `-fast` variant at fast rates.
    const { id } = rawModelFor(facts.model, 'openaiChatCompletions', {
      reasoningEffort: facts.payload.reasoning_effort === 'none' ? undefined : facts.payload.reasoning_effort ?? undefined,
    });
    return await scope.next({ ...facts, 'copilot.modelId': id });
  },
});

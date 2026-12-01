import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const disableOpenAIResponsesReasoningOnForcedToolChoice = defineStage({
  name: 'openaiResponses.disable-reasoning-on-forced-tool-choice',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const choice = facts.payload.tool_choice;
    const forced = choice === 'required' || (choice !== null && typeof choice === 'object');
    if (!forced || !facts.model.enabledFlags.includes('disable-reasoning-on-forced-tool-choice')) {
      return await scope.next(facts);
    }
    return await scope.next({
      ...facts,
      payload: { ...facts.payload, reasoning: { effort: 'none' } },
    });
  },
});

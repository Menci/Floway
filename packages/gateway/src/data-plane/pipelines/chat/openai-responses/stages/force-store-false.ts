import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const forceOpenAIResponsesStoreFalse = defineStage({
  name: 'openaiResponses.force-store-false',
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
    if (!facts.model.enabledFlags.includes('openai-responses-store-false')) {
      return await scope.next(facts);
    }
    return await scope.next({ ...facts, payload: { ...facts.payload, store: false } });
  },
});

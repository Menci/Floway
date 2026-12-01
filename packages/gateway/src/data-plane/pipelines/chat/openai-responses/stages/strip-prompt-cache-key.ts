import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const stripOpenAIResponsesPromptCacheKey = defineStage({
  name: 'openaiResponses.strip-prompt-cache-key',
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
    if (!facts.model.enabledFlags.includes('strip-prompt-cache-key') || facts.payload.prompt_cache_key === undefined) {
      return await scope.next(facts);
    }
    const { prompt_cache_key: _promptCacheKey, ...payload } = facts.payload;
    return await scope.next({ ...facts, payload });
  },
});

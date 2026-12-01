import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

export const stripOpenAIChatCompletionsPromptCacheKey = defineStage({
  name: 'openaiChatCompletions.strip-prompt-cache-key',
  through: {
    request: {
      needs: {
        payload: required<OpenAIChatCompletionsPayloadEx>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<OpenAIChatCompletionsPayloadEx>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: (facts, scope) => {
    if (
      !facts.model.enabledFlags.includes('strip-prompt-cache-key')
      || facts.payload.prompt_cache_key === undefined
    ) {
      return scope.next(facts);
    }
    const { prompt_cache_key: _stripped, ...payload } = facts.payload;
    return scope.next({ ...facts, payload });
  },
});

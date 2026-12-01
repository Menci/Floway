import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

const hasForcedToolChoice = (payload: OpenAIChatCompletionsPayloadEx): boolean => {
  const choice = payload.tool_choice;
  if (choice === undefined || choice === null) return false;
  return typeof choice === 'string' ? choice === 'required' : true;
};

export const disableOpenAIChatCompletionsForcedToolReasoning = defineStage({
  name: 'openaiChatCompletions.disable-reasoning-on-forced-tool-choice',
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
      !facts.model.enabledFlags.includes('disable-reasoning-on-forced-tool-choice')
      || !hasForcedToolChoice(facts.payload)
    ) {
      return scope.next(facts);
    }
    return scope.next({
      ...facts,
      payload: { ...facts.payload, reasoning_effort: 'none' },
    });
  },
});

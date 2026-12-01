import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

export const normalizeOpenAIChatCompletionsEmptyToolsToolChoice = defineStage({
  name: 'openaiChatCompletions.normalize-empty-tools-tool-choice',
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
      !facts.model.enabledFlags.includes('empty-tools-tool-choice-none')
      || !Array.isArray(facts.payload.tools)
      || facts.payload.tools.length !== 0
    ) {
      return scope.next(facts);
    }
    return scope.next({
      ...facts,
      payload: { ...facts.payload, tool_choice: 'none' },
    });
  },
});

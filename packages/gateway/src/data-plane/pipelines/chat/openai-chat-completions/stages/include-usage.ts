import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

// OpenAI Chat Completions streaming emits the final usage carrier chunk only when
// `stream_options.include_usage` is enabled.
// https://platform.openai.com/docs/api-reference/chat/create
export const includeOpenAIChatCompletionsUsage = defineStage({
  name: 'openaiChatCompletions.include-usage',
  through: {
    request: {
      needs: { payload: required<OpenAIChatCompletionsPayloadEx>() },
      provides: { payload: required<OpenAIChatCompletionsPayloadEx>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: (facts, scope) => scope.next({
    ...facts,
    payload: {
      ...facts.payload,
      stream_options: facts.payload.stream_options
        ? { ...facts.payload.stream_options, include_usage: true }
        : { include_usage: true },
    },
  }),
});

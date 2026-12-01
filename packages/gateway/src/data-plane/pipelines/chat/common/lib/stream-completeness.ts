import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  createGeminiGenerateContentCandidateCompletion,
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  isGeminiGenerateContentTerminalEvent,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import {
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

export interface StreamCompletenessValidator<Item> {
  observe(item: Item): void;
  isComplete(): boolean;
  readonly incompleteMessage: string;
}

export const createAnthropicMessagesCompletenessValidator = (): StreamCompletenessValidator<AnthropicMessagesStreamEventEx> => {
  let completed = false;
  return {
    observe: event => {
      if (event.type === 'message_stop') completed = true;
    },
    isComplete: () => completed,
    incompleteMessage: ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  };
};

export const createGeminiGenerateContentCompletenessValidator = (): StreamCompletenessValidator<GeminiGenerateContentStreamEvent> => {
  const completion = createGeminiGenerateContentCandidateCompletion();
  let terminalSeen = false;
  return {
    observe: event => {
      if (isGeminiGenerateContentTerminalEvent(event)) {
        terminalSeen = true;
        return;
      }
      completion.observe(event);
    },
    isComplete: () => terminalSeen || completion.isComplete(),
    incompleteMessage: GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  };
};

export const createOpenAIResponsesCompletenessValidator = (): StreamCompletenessValidator<OpenAIResponsesStreamEventEx> => {
  let completed = false;
  return {
    observe: event => {
      if (isOpenAIResponsesTerminalEvent(event)) completed = true;
    },
    isComplete: () => completed,
    incompleteMessage: OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  };
};

export const createOpenAIChatCompletionsCompletenessValidator = (
  expectedChoices = 1,
): StreamCompletenessValidator<OpenAIChatCompletionsStreamEvent> => {
  const finishedChoices = new Set<number>();
  return {
    observe: event => {
      for (const { index, finish_reason: reason } of event.choices) {
        if (reason != null && Number.isInteger(index) && index >= 0 && index < expectedChoices) {
          finishedChoices.add(index);
        }
      }
    },
    isComplete: () => finishedChoices.size === expectedChoices,
    incompleteMessage: 'OpenAI Chat Completions stream ended before all choices finished.',
  };
};

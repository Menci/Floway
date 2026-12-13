import type { AnthropicMessagesInputAssistantTurn } from '../protocols/anthropic-messages/as-target/assistant-turn.ts';
import type { GeminiGenerateContentInputAssistantTurn } from '../protocols/gemini-generate-content/as-target/assistant-turn.ts';
import type { OpenAIChatCompletionsInputAssistantTurn } from '../protocols/openai-chat-completions/as-target/assistant-turn.ts';
import type { OpenAIResponsesInputAssistantTurn } from '../protocols/openai-responses/as-target/assistant-turn.ts';
import type { TextValue } from '@floway-dev/protocols/common';

export interface InputAssistantTurnByProtocol<TText extends TextValue = string> {
  openaiChatCompletions: OpenAIChatCompletionsInputAssistantTurn<TText>;
  openaiResponses: OpenAIResponsesInputAssistantTurn<TText>;
  anthropicMessages: AnthropicMessagesInputAssistantTurn<TText>;
  geminiGenerateContent: GeminiGenerateContentInputAssistantTurn<TText>;
}

export type InputAssistantTurnFor<
  Protocol extends keyof InputAssistantTurnByProtocol,
  TText extends TextValue = string,
> = InputAssistantTurnByProtocol<TText>[Protocol];

export type AssistantTurnProtocol = keyof InputAssistantTurnByProtocol;

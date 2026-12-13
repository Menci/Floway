import type { AnthropicMessagesSourceAssistantTurn } from '../protocols/anthropic-messages/as-source/round-trip.ts';
import type { GeminiGenerateContentSourceAssistantTurn } from '../protocols/gemini-generate-content/as-source/round-trip.ts';
import type { OpenAIChatCompletionsSourceAssistantTurn } from '../protocols/openai-chat-completions/as-source/round-trip.ts';
import type { OpenAIResponsesSourceAssistantTurn } from '../protocols/openai-responses/as-source/round-trip.ts';
import type { TextValue } from '@floway-dev/protocols/common';

/**
 * Source sidecars authenticate the source's native assistant structure.
 * Target replay uses InputAssistantTurnFor.
 */
interface SourceAssistantTurnByProtocol<TText extends TextValue = string> {
  openaiChatCompletions: OpenAIChatCompletionsSourceAssistantTurn<TText>;
  openaiResponses: OpenAIResponsesSourceAssistantTurn<TText>;
  anthropicMessages: AnthropicMessagesSourceAssistantTurn<TText>;
  geminiGenerateContent: GeminiGenerateContentSourceAssistantTurn<TText>;
}

export type SourceAssistantTurnFor<
  Protocol extends keyof SourceAssistantTurnByProtocol,
  TText extends TextValue = string,
> = SourceAssistantTurnByProtocol<TText>[Protocol];

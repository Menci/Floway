import { partitionConversationTurns } from '../../../composition/reading.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { OpenAIChatCompletionsAssistantMessage, OpenAIChatCompletionsAssistantMessageEx, OpenAIChatCompletionsMessage, OpenAIChatCompletionsMessageEx } from '@floway-dev/protocols/openai-chat-completions';

export type OpenAIChatCompletionsConversationMessage = OpenAIChatCompletionsMessage<TextValue> | OpenAIChatCompletionsMessageEx<TextValue>;
export type OpenAIChatCompletionsConversationTurn =
  | { role: 'assistant'; items: [OpenAIChatCompletionsAssistantMessage<TextValue> | OpenAIChatCompletionsAssistantMessageEx<TextValue>] }
  | { role: 'client'; items: Exclude<OpenAIChatCompletionsMessageEx<TextValue>, { role: 'assistant' }>[] };

export const partitionOpenAIChatCompletionsTurns = (
  messages: readonly OpenAIChatCompletionsConversationMessage[],
): OpenAIChatCompletionsConversationTurn[] =>
  partitionConversationTurns(
    messages,
    (message): message is OpenAIChatCompletionsAssistantMessage<TextValue> | OpenAIChatCompletionsAssistantMessageEx<TextValue> =>
      message.role === 'assistant',
    false,
  ) as OpenAIChatCompletionsConversationTurn[];

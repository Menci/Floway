import type { TextValue } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsAssistantMessage, OpenAIChatCompletionsAssistantMessageEx, OpenAIChatCompletionsMessage } from '@floway-dev/protocols/openai-chat-completions';

export type OpenAIChatCompletionsConversationMessage = OpenAIChatCompletionsMessage<TextValue> | OpenAIChatCompletionsAssistantMessageEx<TextValue>;
export type OpenAIChatCompletionsConversationTurn =
  | { role: 'assistant'; items: [OpenAIChatCompletionsAssistantMessage<TextValue> | OpenAIChatCompletionsAssistantMessageEx<TextValue>] }
  | { role: 'client'; items: Exclude<OpenAIChatCompletionsMessage<TextValue>, { role: 'assistant' }>[] };

export const partitionOpenAIChatCompletionsTurns = (messages: readonly OpenAIChatCompletionsConversationMessage[]): OpenAIChatCompletionsConversationTurn[] => {
  const turns: OpenAIChatCompletionsConversationTurn[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      turns.push({ role: 'assistant', items: [message] });
      continue;
    }
    const previous = turns.at(-1);
    if (previous?.role === 'client') previous.items.push(message);
    else turns.push({ role: 'client', items: [message] });
  }
  return turns;
};

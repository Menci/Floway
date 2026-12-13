import type { AnthropicMessagesAssistantMessage, AnthropicMessagesMessage } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';

export type AnthropicMessagesConversationTurn =
  | { role: 'assistant'; items: AnthropicMessagesAssistantMessage<TextValue>[] }
  | { role: 'client'; items: Exclude<AnthropicMessagesMessage<TextValue>, { role: 'assistant' }>[] };

export const partitionAnthropicMessagesTurns = (messages: readonly AnthropicMessagesMessage<TextValue>[]): AnthropicMessagesConversationTurn[] => {
  const turns: AnthropicMessagesConversationTurn[] = [];
  for (const message of messages) {
    const previous = turns.at(-1);
    if (message.role === 'assistant') {
      if (previous?.role === 'assistant') previous.items.push(message);
      else turns.push({ role: 'assistant', items: [message] });
      continue;
    }
    if (previous?.role === 'client') previous.items.push(message);
    else turns.push({ role: 'client', items: [message] });
  }
  return turns;
};

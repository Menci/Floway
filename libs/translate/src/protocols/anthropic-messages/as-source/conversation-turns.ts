import { partitionConversationTurns } from '../../../composition/reading.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { AnthropicMessagesAssistantMessage, AnthropicMessagesMessage } from '@floway-dev/protocols/anthropic-messages';

export type AnthropicMessagesConversationTurn =
  | { role: 'assistant'; items: AnthropicMessagesAssistantMessage<TextValue>[] }
  | { role: 'client'; items: Exclude<AnthropicMessagesMessage<TextValue>, { role: 'assistant' }>[] };

export const partitionAnthropicMessagesTurns = (
  messages: readonly AnthropicMessagesMessage<TextValue>[],
): AnthropicMessagesConversationTurn[] =>
  partitionConversationTurns(
    messages,
    (message): message is AnthropicMessagesAssistantMessage<TextValue> => message.role === 'assistant',
  );

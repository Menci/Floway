import type { TextValue } from '@floway-dev/protocols/common';
import { isOpenAIResponsesAssistantInputItem, type CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';

export type OpenAIResponsesConversationTurn = {
  readonly role: 'assistant' | 'client';
  readonly items: CanonicalOpenAIResponsesInputItem<TextValue>[];
};

export const partitionOpenAIResponsesTurns = (input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[]): OpenAIResponsesConversationTurn[] => {
  const turns: { role: 'assistant' | 'client'; items: CanonicalOpenAIResponsesInputItem<TextValue>[] }[] = [];
  for (const item of input) {
    // `agent_message` can appear as model output in Responses, while in input
    // cross-protocol translation lowers it into a framed user-role slot.
    const role = item.type !== 'agent_message' && isOpenAIResponsesAssistantInputItem(item) ? 'assistant' : 'client';
    const previous = turns.at(-1);
    if (previous?.role === role) previous.items.push(item);
    else turns.push({ role, items: [item] });
  }
  return turns;
};

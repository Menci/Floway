import { isOpenAIResponsesAssistantInputItem, type CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';

export type OpenAIResponsesConversationTurn = {
  readonly role: 'assistant' | 'client';
  readonly startIndex: number;
  readonly items: CanonicalOpenAIResponsesInputItem[];
};

export const partitionOpenAIResponsesTurns = (input: readonly CanonicalOpenAIResponsesInputItem[]): OpenAIResponsesConversationTurn[] => {
  const turns: { role: 'assistant' | 'client'; startIndex: number; items: CanonicalOpenAIResponsesInputItem[] }[] = [];
  for (const [index, item] of input.entries()) {
    // `agent_message` can appear as model output in Responses, while in input
    // cross-protocol translation lowers it into a framed user-role slot.
    const role = item.type !== 'agent_message' && isOpenAIResponsesAssistantInputItem(item) ? 'assistant' : 'client';
    const previous = turns.at(-1);
    if (previous?.role === role) previous.items.push(item);
    else turns.push({ role, startIndex: index, items: [item] });
  }
  return turns;
};

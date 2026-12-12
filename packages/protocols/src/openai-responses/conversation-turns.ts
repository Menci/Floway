import { isOpenAIResponsesAssistantInputItem } from './assistant-items.ts';
import type { CanonicalOpenAIResponsesInputItem } from './index.ts';

export type OpenAIResponsesConversationTurn = {
  readonly role: 'assistant' | 'client';
  readonly items: CanonicalOpenAIResponsesInputItem[];
};

export const partitionOpenAIResponsesTurns = (
  input: readonly CanonicalOpenAIResponsesInputItem[],
): OpenAIResponsesConversationTurn[] => {
  const turns: { role: 'assistant' | 'client'; items: CanonicalOpenAIResponsesInputItem[] }[] = [];
  for (const item of input) {
    const role = isOpenAIResponsesAssistantInputItem(item) ? 'assistant' : 'client';
    const previous = turns.at(-1);
    if (previous?.role === role) previous.items.push(item);
    else turns.push({ role, items: [item] });
  }
  return turns;
};

import type { TextValue } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentContent } from '@floway-dev/protocols/gemini-generate-content';

export type GeminiGenerateContentConversationTurn = { role: 'assistant' | 'client'; items: GeminiGenerateContentContent<TextValue>[] };

export const partitionGeminiGenerateContentTurns = (contents: readonly GeminiGenerateContentContent<TextValue>[]): GeminiGenerateContentConversationTurn[] => {
  const turns: GeminiGenerateContentConversationTurn[] = [];
  for (const content of contents) {
    const role = content.role === 'model' ? 'assistant' : 'client';
    const previous = turns.at(-1);
    if (previous?.role === role) previous.items.push(content);
    else turns.push({ role, items: [content] });
  }
  return turns;
};

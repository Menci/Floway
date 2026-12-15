import type { TextValue } from '@floway-dev/protocols/common';
import {
  geminiGenerateContentPartKind,
  type GeminiGenerateContentContent,
} from '@floway-dev/protocols/gemini-generate-content';

export type GeminiGenerateContentConversationTurn = { role: 'assistant' | 'client'; items: GeminiGenerateContentContent<TextValue>[] };

// Google's GenerateContent API accepts `functionResponse` turns under `role: 'user'`,
// legacy SDKs emit `role: 'function'`, and Antigravity CLI (`genaisdk.buildGenerateContentRequest`)
// emits `role: 'model'` on dedicated `functionResponse` contents. Partition those
// function-response-only contents as client turns so they map to IR `tool_result`
// items without merging into (and breaking the round-trip digest of) the preceding
// assistant `functionCall` turn.
export const isGeminiFunctionResponseContent = (content: GeminiGenerateContentContent<TextValue>): boolean => {
  const parts = content.parts;
  if (parts === undefined || parts.length === 0) return false;
  let sawFunctionResponse = false;
  for (const part of parts) {
    const kind = geminiGenerateContentPartKind(part);
    if (kind === null) continue;
    if (kind !== 'function_response') return false;
    sawFunctionResponse = true;
  }
  return sawFunctionResponse;
};

export const partitionGeminiGenerateContentTurns = (contents: readonly GeminiGenerateContentContent<TextValue>[]): GeminiGenerateContentConversationTurn[] => {
  const turns: GeminiGenerateContentConversationTurn[] = [];
  for (const content of contents) {
    const role = content.role === 'model' && !isGeminiFunctionResponseContent(content) ? 'assistant' : 'client';
    const previous = turns.at(-1);
    if (previous?.role === role) previous.items.push(content);
    else turns.push({ role, items: [content] });
  }
  return turns;
};

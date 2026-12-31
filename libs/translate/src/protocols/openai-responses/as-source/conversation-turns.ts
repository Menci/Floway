import { partitionConversationTurns } from '../../../composition/reading.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { isOpenAIResponsesAssistantInputItem, type CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';

export type OpenAIResponsesConversationTurn = {
  readonly role: 'assistant' | 'client';
  readonly items: CanonicalOpenAIResponsesInputItem<TextValue>[];
};

export const partitionOpenAIResponsesTurns = (
  input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): OpenAIResponsesConversationTurn[] =>
  partitionConversationTurns(
    input,
    // `agent_message` can appear as model output in Responses, while in input
    // cross-protocol translation lowers it into a framed user-role slot.
    item => item.type !== 'agent_message' && isOpenAIResponsesAssistantInputItem(item),
  );

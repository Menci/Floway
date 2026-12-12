import { expect, test } from 'vitest';

import {
  isOpenAIResponsesAssistantInputItem,
  isOpenAIResponsesOutputBoundaryItem,
  type CanonicalOpenAIResponsesInputItem,
} from '../../src/openai-responses/index.ts';

test('isOpenAIResponsesOutputBoundaryItem includes compaction records while leaving assistant-turn partitioning unchanged', () => {
  const userMessage: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'user', content: 'hi' };
  const assistantMessage: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'assistant', content: 'hello' };
  const compaction: CanonicalOpenAIResponsesInputItem = { type: 'compaction', encrypted_content: 'cmp_blob' };
  const compactionSummary: CanonicalOpenAIResponsesInputItem = { type: 'compaction_summary', encrypted_content: 'cmp_blob_2' };

  expect(isOpenAIResponsesOutputBoundaryItem(userMessage)).toBe(false);
  expect(isOpenAIResponsesOutputBoundaryItem(assistantMessage)).toBe(true);
  expect(isOpenAIResponsesOutputBoundaryItem(compaction)).toBe(true);
  expect(isOpenAIResponsesOutputBoundaryItem(compactionSummary)).toBe(true);
  expect(isOpenAIResponsesAssistantInputItem(compaction)).toBe(false);
});

import { expect, test } from 'vitest';

import {
  isOpenAIResponsesAssistantInputItem,
  isOpenAIResponsesOutputBoundaryItem,
  partitionOpenAIResponsesTurns,
  type CanonicalOpenAIResponsesInputItem,
} from '../../src/openai-responses/index.ts';

test.each(['additional_tools', 'tool_search_output'] as const)('%s belongs to the user side and separates assistant turns', type => {
  const first: CanonicalOpenAIResponsesInputItem = { type: 'function_call', call_id: 'first', name: 'lookup', arguments: '{}' };
  const second: CanonicalOpenAIResponsesInputItem = { type: 'function_call', call_id: 'second', name: 'lookup', arguments: '{}' };
  const output: CanonicalOpenAIResponsesInputItem = { type: 'function_call_output', call_id: 'first', output: 'result' };
  const inventory: CanonicalOpenAIResponsesInputItem = type === 'additional_tools'
    ? { type, role: 'developer', tools: [] }
    : { type, call_id: 'load', execution: 'client', tools: [] };

  expect(partitionOpenAIResponsesTurns([inventory, first, output, inventory, second, inventory])).toEqual([
    { role: 'client', items: [inventory] },
    { role: 'assistant', items: [first] },
    { role: 'client', items: [output, inventory] },
    { role: 'assistant', items: [second] },
    { role: 'client', items: [inventory] },
  ]);
});

test('isOpenAIResponsesOutputBoundaryItem includes compaction records while leaving assistant-turn partitioning unchanged', () => {
  const userMessage: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'user', content: 'hi' };
  const assistantMessage: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'assistant', content: 'hello' };
  const compaction: CanonicalOpenAIResponsesInputItem = { type: 'compaction', encrypted_content: 'cmp_blob' };
  const compactionSummary: CanonicalOpenAIResponsesInputItem = { type: 'compaction_summary', encrypted_content: 'cmp_blob_2' };
  const toolOutput: CanonicalOpenAIResponsesInputItem = { type: 'function_call_output', call_id: 'c1', output: 'ok' };

  expect(isOpenAIResponsesOutputBoundaryItem(userMessage)).toBe(false);
  expect(isOpenAIResponsesOutputBoundaryItem(toolOutput)).toBe(false);
  expect(isOpenAIResponsesOutputBoundaryItem(assistantMessage)).toBe(true);
  expect(isOpenAIResponsesOutputBoundaryItem(compaction)).toBe(true);
  expect(isOpenAIResponsesOutputBoundaryItem(compactionSummary)).toBe(true);
  expect(isOpenAIResponsesAssistantInputItem(compaction)).toBe(false);
  expect(isOpenAIResponsesAssistantInputItem(compactionSummary)).toBe(false);
});

import { expect, test } from 'vitest';

import { createChatGPTResponsesOutputRestorer } from '../src/responses-output.ts';
import type { Result } from '@floway-dev/pipeline';
import type { OpenAIResponsesOutputItemEx, OpenAIResponsesResultEx, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

const reasoning: OpenAIResponsesOutputItemEx = { type: 'reasoning', id: 'rs_0', summary: [], encrypted_content: 'reasoning' };
const message: OpenAIResponsesOutputItemEx = {
  type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'answer', annotations: [] }],
};

const response = (output: OpenAIResponsesOutputItemEx[], status: OpenAIResponsesResultEx['status'] = 'completed'): OpenAIResponsesResultEx => ({
  id: 'resp_1', object: 'response', model: 'test-model', status, output, error: null, incomplete_details: null,
  usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
});

const restoreAll = (events: OpenAIResponsesStreamEventEx[]): Result<OpenAIResponsesStreamEventEx, TypeError>[] => {
  const restore = createChatGPTResponsesOutputRestorer();
  return events.map(event => restore(event));
};

test('restores an empty Codex terminal in output_index order without changing item events or response metadata', () => {
  const terminal = response([]);
  const events: OpenAIResponsesStreamEventEx[] = [
    { type: 'response.created', response: { ...terminal, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.completed', sequence_number: 12, response: terminal },
  ];
  const results = restoreAll(events);
  expect(results.slice(0, 3)).toEqual(events.slice(0, 3).map(value => ({ ok: true, value })));
  expect(results[3]).toEqual({
    ok: true,
    value: { ...events[3], response: { ...terminal, output: [reasoning, message] } },
  });
  expect(terminal.output).toEqual([]);
});

test.each([
  ['response.incomplete', 'incomplete'],
  ['response.failed', 'failed'],
] as const)('preserves an unfinished snapshot item at its added index while repairing %s', (type, status) => {
  const pending = { ...message, status: 'in_progress' };
  const terminalItem = { ...message, status: status === 'incomplete' ? 'incomplete' : 'in_progress' };
  const terminal: OpenAIResponsesResultEx = {
    ...response([terminalItem], status),
    ...(status === 'incomplete'
      ? { incomplete_details: { reason: 'max_output_tokens' } }
      : { error: { code: 'server_error', message: 'upstream failed' } }),
  };
  const results = restoreAll([
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.added', output_index: 1, item: pending },
    type === 'response.incomplete'
      ? { type, response: terminal }
      : { type, response: terminal },
  ]);
  expect(results[2]).toEqual({
    ok: true,
    value: { type, response: { ...terminal, output: [reasoning, terminalItem] } },
  });
});

test('returns a TypeError result for a terminal-only item whose position cannot be determined during omission repair', () => {
  const results = restoreAll([
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.completed', response: response([message]) },
  ]);
  expect(results[0]).toEqual({ ok: true, value: { type: 'response.output_item.done', output_index: 0, item: reasoning } });
  expect(results[1]).toEqual({ ok: false, error: expect.any(TypeError) });
});

test('returns a TypeError result for an item ID observed at conflicting output indices', () => {
  const results = restoreAll([
    { type: 'response.output_item.added', output_index: 0, item: reasoning },
    { type: 'response.output_item.done', output_index: 1, item: reasoning },
  ]);
  expect(results[0]).toEqual({ ok: true, value: { type: 'response.output_item.added', output_index: 0, item: reasoning } });
  expect(results[1]).toEqual({ ok: false, error: expect.any(TypeError) });
});

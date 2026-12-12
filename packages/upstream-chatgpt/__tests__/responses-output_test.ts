import { expect, test } from 'vitest';

import { restoreChatGPTResponsesOutput } from '../src/responses-output.ts';
import { ok, type Result } from '@floway-dev/pipeline';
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

const restore = async (events: OpenAIResponsesStreamEventEx[]): Promise<OpenAIResponsesStreamEventEx[]> => {
  const source = async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, never>> {
    for (const event of events) yield ok(event);
  };
  const out: OpenAIResponsesStreamEventEx[] = [];
  for await (const item of restoreChatGPTResponsesOutput(source())) {
    if (item.ok) out.push(item.value);
  }
  return out;
};

test('restores an empty Codex terminal in output_index order without changing item events or response metadata', async () => {
  const terminal = response([]);
  const events: OpenAIResponsesStreamEventEx[] = [
    { type: 'response.created', response: { ...terminal, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.completed', sequence_number: 12, response: terminal },
  ];
  const restored = await restore(events);
  expect(restored.slice(0, 3)).toEqual(events.slice(0, 3));
  expect(restored[3]).toEqual({ ...events[3], response: { ...terminal, output: [reasoning, message] } });
  expect(terminal.output).toEqual([]);
});

test.each([
  ['response.incomplete', 'incomplete'],
  ['response.failed', 'failed'],
] as const)('preserves an unfinished snapshot item at its added index while repairing %s', async (type, status) => {
  const pending = { ...message, status: 'in_progress' };
  const terminalItem = { ...message, status: status === 'incomplete' ? 'incomplete' : 'in_progress' };
  const terminal = {
    ...response([terminalItem], status),
    ...(status === 'incomplete'
      ? { incomplete_details: { reason: 'max_output_tokens' } }
      : { error: { type: 'server_error', message: 'upstream failed' } }),
  };
  const restored = await restore([
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.added', output_index: 1, item: pending },
    { type, response: terminal } as OpenAIResponsesStreamEventEx,
  ]);
  expect(restored[2]).toEqual({ type, response: { ...terminal, output: [reasoning, terminalItem] } });
});

test('rejects a terminal-only item whose position cannot be determined during omission repair', async () => {
  await expect(restore([
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.completed', response: response([message]) },
  ])).rejects.toThrow();
});

test('rejects an item ID observed at conflicting output indices', async () => {
  await expect(restore([
    { type: 'response.output_item.added', output_index: 0, item: reasoning },
    { type: 'response.output_item.done', output_index: 1, item: reasoning },
    { type: 'response.completed', response: response([]) },
  ])).rejects.toThrow();
});

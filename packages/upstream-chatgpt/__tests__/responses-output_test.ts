import { expect, test } from 'vitest';

import {
  createChatGPTResponsesOutputRestorer,
  type RestoreChatGPTResponsesOutputOptions,
} from '../src/responses-output.ts';
import type { Result } from '@floway-dev/pipeline';
import type { ProtocolDecodeError } from '@floway-dev/protocols/common';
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

type RestoredFrame = Result<OpenAIResponsesStreamEventEx, ProtocolDecodeError>;

const okFrame = (value: OpenAIResponsesStreamEventEx): RestoredFrame => ({ ok: true, value });

const restore = (
  events: readonly OpenAIResponsesStreamEventEx[],
  options?: RestoreChatGPTResponsesOutputOptions,
): RestoredFrame[] => {
  const restorer = createChatGPTResponsesOutputRestorer(options);
  const frames: RestoredFrame[] = [];
  for (const event of events) {
    const next = restorer.push(event);
    frames.push(next);
    if (!next.ok) break;
  }
  return frames;
};

test('restores an empty Codex terminal in output_index order without changing item events or response metadata', () => {
  const terminal = response([]);
  const events: OpenAIResponsesStreamEventEx[] = [
    { type: 'response.created', response: { ...terminal, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.completed', sequence_number: 12, response: terminal },
  ];
  const frames = restore(events);
  expect(frames.slice(0, 3)).toEqual(events.slice(0, 3).map(okFrame));
  expect(frames[3]).toEqual(okFrame({ ...events[3], response: { ...terminal, output: [reasoning, message] } } as OpenAIResponsesStreamEventEx));
  expect(terminal.output).toEqual([]);
  expect(frames).toHaveLength(4);
});

test.each([
  ['response.incomplete', 'incomplete'],
  ['response.failed', 'failed'],
] as const)('preserves an unfinished snapshot item at its added index while repairing %s', (type, status) => {
  const pending = { ...message, status: 'in_progress' };
  const terminalItem = { ...message, status: status === 'incomplete' ? 'incomplete' : 'in_progress' };
  const terminal = {
    ...response([terminalItem], status),
    ...(status === 'incomplete'
      ? { incomplete_details: { reason: 'max_output_tokens' } }
      : { error: { type: 'server_error', message: 'upstream failed' } }),
  };
  const frames = restore([
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.added', output_index: 1, item: pending },
    { type, response: terminal } as OpenAIResponsesStreamEventEx,
  ]);
  expect(frames[2]).toEqual(okFrame({ type, response: { ...terminal, output: [reasoning, terminalItem] } } as OpenAIResponsesStreamEventEx));
});

test('emits a protocol Err frame for a terminal-only item whose position cannot be determined during omission repair', () => {
  const frames = restore([
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.completed', response: response([message]) },
  ]);
  expect(frames).toHaveLength(2);
  expect(frames[0]).toEqual(okFrame({ type: 'response.output_item.done', output_index: 0, item: reasoning }));
  expect(frames[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
});

test('emits a protocol Err frame for an item ID observed at conflicting output indices', () => {
  const frames = restore([
    { type: 'response.output_item.added', output_index: 0, item: reasoning },
    { type: 'response.output_item.done', output_index: 1, item: reasoning },
    { type: 'response.completed', response: response([]) },
  ]);
  expect(frames).toHaveLength(2);
  expect(frames[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
});

test('turns buffered output overflow into an ordinary protocol Err frame instead of throwing RangeError', () => {
  const oversized: OpenAIResponsesOutputItemEx = {
    type: 'message',
    id: 'msg_big',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'x'.repeat(512), annotations: [] }],
  };
  const frames = restore([
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.done', output_index: 1, item: oversized },
    { type: 'response.completed', response: response([]) },
  ], { maxBytes: 256 });

  expect(frames).toHaveLength(2);
  expect(frames[0]).toEqual(okFrame({ type: 'response.output_item.done', output_index: 0, item: reasoning }));
  expect(frames[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
  if (frames[1] && !frames[1].ok && frames[1].error.kind === 'protocol') {
    expect(frames[1].error.cause).not.toBeInstanceOf(RangeError);
    expect((frames[1].error.cause as Error).message).toContain('256 bytes');
  }

  const restorer = createChatGPTResponsesOutputRestorer({ maxBytes: 128 });
  const overflow = restorer.push({ type: 'response.output_item.done', output_index: 0, item: oversized });
  expect(overflow).toMatchObject({ ok: false, error: { kind: 'protocol' } });
});

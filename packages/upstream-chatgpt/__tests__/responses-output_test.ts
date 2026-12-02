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

test('malformed non-string item.id never poisons byte accounting with NaN and still enforces maxBytes', () => {
  const malformedNumericIdItem = {
    type: 'reasoning',
    id: 12345,
    summary: [],
  } as unknown as OpenAIResponsesOutputItemEx;
  const oversized: OpenAIResponsesOutputItemEx = {
    type: 'message',
    id: 'msg_big',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'y'.repeat(512), annotations: [] }],
  };
  const frames = restore([
    { type: 'response.output_item.added', output_index: 0, item: malformedNumericIdItem },
    { type: 'response.output_item.done', output_index: 1, item: oversized },
    { type: 'response.completed', response: response([]) },
  ], { maxBytes: 256 });

  expect(frames).toHaveLength(2);
  expect(frames[0]?.ok).toBe(true);
  expect(frames[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
  if (frames[1] && !frames[1].ok && frames[1].error.kind === 'protocol') {
    expect((frames[1].error.cause as Error).message).toContain('256 bytes');
  }

  const oversizedObjectIdItem = {
    type: 'reasoning',
    id: { huge: 'z'.repeat(512) },
    summary: [],
  } as unknown as OpenAIResponsesOutputItemEx;
  const restorer = createChatGPTResponsesOutputRestorer({ maxBytes: 256 });
  const objectIdOverflow = restorer.push({
    type: 'response.output_item.added',
    output_index: 0,
    item: oversizedObjectIdItem,
  });
  expect(objectIdOverflow).toMatchObject({ ok: false, error: { kind: 'protocol' } });
});

test('handles 3500-level deeply nested JSON iteratively without RangeError stack overflow', () => {
  let nestedArray: unknown = 'leaf';
  let nestedObject: unknown = 'leaf';
  for (let depth = 0; depth < 3_500; depth += 1) {
    nestedArray = [nestedArray];
    nestedObject = { child: nestedObject };
  }

  const deepItem = {
    type: 'reasoning',
    id: 'rs_deep',
    summary: [],
    nestedArray,
    nestedObject,
  } as unknown as OpenAIResponsesOutputItemEx;

  // Fits within generous budget without blowing the JS call stack.
  const okRestorer = createChatGPTResponsesOutputRestorer({ maxBytes: 10_000_000 });
  const okResult = okRestorer.push({ type: 'response.output_item.done', output_index: 0, item: deepItem });
  expect(okResult.ok).toBe(true);

  // Exceeds tight budget cleanly as a protocol Err frame rather than RangeError.
  const boundedRestorer = createChatGPTResponsesOutputRestorer({ maxBytes: 1_024 });
  const boundedResult = boundedRestorer.push({ type: 'response.output_item.done', output_index: 0, item: deepItem });
  expect(boundedResult).toMatchObject({ ok: false, error: { kind: 'protocol' } });
  if (!boundedResult.ok) {
    expect(boundedResult.error.cause).not.toBeInstanceOf(RangeError);
    expect((boundedResult.error.cause as Error).message).toContain('1024 bytes');
  }
});

test('formats non-coercible object and JSON.rawJSON item IDs in conflict and omission-repair errors without throwing TypeError', () => {
  const nonCoercibleId = { toString: null, valueOf: null };
  const secondNonCoercibleId = Object.assign(Object.create(null) as Record<string, unknown>, { k: 1 });
  const rawJsonId = (JSON as typeof JSON & { rawJSON: (text: string) => unknown }).rawJSON('9007199254740993');

  const itemWithNonCoercible = {
    type: 'reasoning',
    id: nonCoercibleId,
    summary: [],
  } as unknown as OpenAIResponsesOutputItemEx;

  // 1. Conflicting output_index for same non-coercible object id
  const indexConflict = restore([
    { type: 'response.output_item.added', output_index: 0, item: itemWithNonCoercible },
    { type: 'response.output_item.done', output_index: 1, item: itemWithNonCoercible },
  ]);
  expect(indexConflict[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
  if (indexConflict[1] && !indexConflict[1].ok) {
    expect((indexConflict[1].error.cause as Error).message).toContain('conflicting output_index');
  }

  // 2. Conflicting item IDs at the same output_index (non-coercible + null-proto)
  const idConflict = restore([
    { type: 'response.output_item.added', output_index: 0, item: itemWithNonCoercible },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'reasoning', id: secondNonCoercibleId, summary: [] } as unknown as OpenAIResponsesOutputItemEx,
    },
  ]);
  expect(idConflict[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
  if (idConflict[1] && !idConflict[1].ok) {
    expect((idConflict[1].error.cause as Error).message).toContain('conflicting item IDs');
  }

  // 3. Omission repair encounters terminal-only non-coercible item.id
  const terminalMissingIndex = restore([
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.completed', response: response([itemWithNonCoercible]) },
  ]);
  expect(terminalMissingIndex[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
  if (terminalMissingIndex[1] && !terminalMissingIndex[1].ok) {
    expect((terminalMissingIndex[1].error.cause as Error).message).toContain('no observed output_index');
  }

  // 4. JSON.rawJSON item.id formats its raw numeric source verbatim on conflict
  const rawJsonItem = {
    type: 'reasoning',
    id: rawJsonId,
    summary: [],
  } as unknown as OpenAIResponsesOutputItemEx;
  const rawJsonConflict = restore([
    { type: 'response.output_item.added', output_index: 0, item: rawJsonItem },
    { type: 'response.output_item.done', output_index: 1, item: rawJsonItem },
  ]);
  expect(rawJsonConflict[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
  if (rawJsonConflict[1] && !rawJsonConflict[1].ok) {
    expect((rawJsonConflict[1].error.cause as Error).message).toContain('9007199254740993');
  }
});

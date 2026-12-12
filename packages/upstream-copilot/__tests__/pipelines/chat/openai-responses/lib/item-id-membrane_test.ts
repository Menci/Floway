import { expect, test } from 'vitest';

import {
  unwrapCopilotItemId,
  wrapCopilotItemId,
} from '../../../../../src/pipelines/chat/openai-responses/lib/item-id-carrier.ts';
import {
  createStreamItemIdState,
  normalizeCompactionStreamEvent,
  normalizeStreamEvent,
  restoreInputItemIds,
} from '../../../../../src/pipelines/chat/openai-responses/lib/item-id-membrane.ts';
import {
  isOpenAIResponsesCompactionItem,
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

const response = (output: OpenAIResponsesOutputItemEx[]): OpenAIResponsesResultEx => ({
  id: 'resp_test',
  object: 'response',
  model: 'test-model',
  output,
  status: 'completed',
  incomplete_details: null,
  error: null,
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
});

const outputItemEvent = (
  kind: 'added' | 'done',
  outputIndex: number,
  item: OpenAIResponsesOutputItemEx,
): OpenAIResponsesStreamEventEx => ({
  type: kind === 'added' ? 'response.output_item.added' : 'response.output_item.done',
  output_index: outputIndex,
  item,
});

const normalizeAll = (events: readonly OpenAIResponsesStreamEventEx[]): OpenAIResponsesStreamEventEx[] => {
  const state = createStreamItemIdState();
  return events.map(event => normalizeStreamEvent(event, state));
};

const eventAt = <TType extends OpenAIResponsesStreamEventEx['type']>(
  events: readonly OpenAIResponsesStreamEventEx[],
  type: TType,
): Extract<OpenAIResponsesStreamEventEx, { type: TType }> => {
  const found = events.find(candidate => candidate.type === type);
  if (found === undefined) throw new Error(`expected ${type}`);
  return found as Extract<OpenAIResponsesStreamEventEx, { type: TType }>;
};

test('normalizes queued output and reuses its public id when the item is added', () => {
  const item: OpenAIResponsesOutputItemEx = { type: 'reasoning', id: 'rs_queued', summary: [], encrypted_content: 'queued state' };
  const events = normalizeAll([
    { type: 'response.queued', response: { ...response([item]), status: 'queued' } },
    outputItemEvent('added', 0, item),
    outputItemEvent('done', 0, item),
  ]);
  const queued = eventAt(events, 'response.queued');
  const added = eventAt(events, 'response.output_item.added');
  const done = eventAt(events, 'response.output_item.done');

  expect(queued.response.output[0]!.id).toMatch(/^rs_[0-9a-f]{32}$/);
  if (queued.response.output[0]!.type !== 'reasoning') throw new Error('expected reasoning item');
  expect(unwrapCopilotItemId(queued.response.output[0]!.encrypted_content!)).toMatchObject({
    kind: 'owned',
    value: 'queued state',
    id: 'rs_queued',
  });
  expect(added.item.id).toBe(queued.response.output[0]!.id);
  expect(done.item.id).toBe(queued.response.output[0]!.id);
});

test('normalizes each reasoning lifecycle observation and rewrites refusal.delta and refusal.done item_ids', () => {
  const reasoningAdded: OpenAIResponsesOutputItemEx = { type: 'reasoning', id: 'rs_added', summary: [], encrypted_content: 'opaque added' };
  const reasoningDone: OpenAIResponsesOutputItemEx = { type: 'reasoning', id: 'rs_done', summary: [], encrypted_content: 'opaque done' };
  const messageAdded: OpenAIResponsesOutputItemEx = { type: 'message', id: 'msg_raw', status: 'in_progress', role: 'assistant', content: [] };

  const events = normalizeAll([
    outputItemEvent('added', 0, reasoningAdded),
    { type: 'response.reasoning_summary_text.delta', item_id: 'rs_mid', output_index: 0, summary_index: 0, delta: 'trace' },
    outputItemEvent('done', 0, reasoningDone),
    outputItemEvent('added', 1, messageAdded),
    { type: 'response.refusal.delta', item_id: 'msg_raw', output_index: 1, content_index: 0, delta: 'cannot' },
    { type: 'response.refusal.done', item_id: 'msg_raw', output_index: 1, content_index: 0, refusal: 'cannot' },
    { type: 'response.completed', response: response([reasoningDone, messageAdded]) },
  ]);

  const msgPublicId = eventAt(events, 'response.output_item.added').item.id;
  expect(msgPublicId).toMatch(/^rs_[0-9a-f]{32}$/);
  const refusalDelta = eventAt(events, 'response.refusal.delta');
  const refusalDone = eventAt(events, 'response.refusal.done');
  const completed = eventAt(events, 'response.completed');
  const messagePublicId = completed.response.output[1]!.id;
  expect(messagePublicId).toMatch(/^msg_[0-9a-f]{32}$/);
  expect(refusalDelta.item_id).toBe(messagePublicId);
  expect(refusalDone.item_id).toBe(messagePublicId);

  // Missing item_id on response.refusal.delta MUST fail closed.
  const state = createStreamItemIdState();
  normalizeStreamEvent(outputItemEvent('added', 0, messageAdded), state);
  expect(() => normalizeStreamEvent({
    type: 'response.refusal.delta',
    output_index: 0,
    content_index: 0,
    delta: 'x',
  } as unknown as OpenAIResponsesStreamEventEx, state)).toThrow('is missing item_id');
});

test.each([
  ['program', { type: 'program', id: 'cm_raw', call_id: 'call_program', code: 'return 1', fingerprint: 'program state' }],
  ['agent_message', {
    type: 'agent_message',
    id: 'amsg_raw',
    author: 'a',
    recipient: 'b',
    content: [{ type: 'encrypted_content', encrypted_content: 'agent state' }],
  }],
  ['compaction', { type: 'compaction', id: 'cmp_raw', encrypted_content: 'compaction state' }],
] as const)('normalizes carrier state on fast-path %s frames', (_type, fixture) => {
  const expanded = openaiResponsesResultToEvents(response([fixture as OpenAIResponsesOutputItemEx]))
    .map(frame => frame.event);
  const events = normalizeAll(expanded);
  const added = eventAt(events, 'response.output_item.added').item;
  const done = eventAt(events, 'response.output_item.done').item;
  const terminal = eventAt(events, 'response.completed').response.output[0]!;

  expect(done.id).toBe(added.id);
  expect(terminal.id).toBe(added.id);
  if (added.type === 'program' && done.type === 'program' && terminal.type === 'program') {
    expect([added, done, terminal].map(item => unwrapCopilotItemId(item.fingerprint))).toEqual([
      expect.objectContaining({ kind: 'owned', value: 'program state', id: 'cm_raw' }),
      expect.objectContaining({ kind: 'owned', value: 'program state', id: 'cm_raw' }),
      expect.objectContaining({ kind: 'owned', value: 'program state', id: 'cm_raw' }),
    ]);
    return;
  }
  if (added.type === 'agent_message' && done.type === 'agent_message' && terminal.type === 'agent_message') {
    const carried = [added, done, terminal].map(item => item.content[0]!);
    expect(carried.map(content => (content.type === 'encrypted_content' && typeof content.encrypted_content === 'string'
      ? unwrapCopilotItemId(content.encrypted_content)
      : null))).toEqual([
      expect.objectContaining({ kind: 'owned', value: 'agent state', id: 'amsg_raw' }),
      expect.objectContaining({ kind: 'owned', value: 'agent state', id: 'amsg_raw' }),
      expect.objectContaining({ kind: 'owned', value: 'agent state', id: 'amsg_raw' }),
    ]);
    return;
  }
  if (isOpenAIResponsesCompactionItem(added) && isOpenAIResponsesCompactionItem(done) && isOpenAIResponsesCompactionItem(terminal)) {
    expect([added, done, terminal].map(item => unwrapCopilotItemId(item.encrypted_content!))).toEqual([
      expect.objectContaining({ kind: 'owned', value: 'compaction state', id: 'cmp_raw' }),
      expect.objectContaining({ kind: 'owned', value: 'compaction state', id: 'cmp_raw' }),
      expect.objectContaining({ kind: 'owned', value: 'compaction state', id: 'cmp_raw' }),
    ]);
    return;
  }
  throw new Error('expected matching carrier item types');
});

test('randomizes uncarried items and preserves shell command events without item_id', () => {
  const fnItem: OpenAIResponsesOutputItemEx = { type: 'function_call', id: 'raw', call_id: 'call', name: 'f', arguments: '{}', status: 'completed' };
  const fnEvents = normalizeAll([
    outputItemEvent('added', 0, fnItem),
    outputItemEvent('done', 0, fnItem),
    { type: 'response.completed', response: response([fnItem]) },
  ]);
  expect(eventAt(fnEvents, 'response.output_item.added').item.id).toMatch(/^fc_[0-9a-f]{32}$/);
  expect(JSON.stringify(fnEvents)).not.toContain('"raw"');

  const shellItem: OpenAIResponsesOutputItemEx = {
    type: 'shell_call', id: 'sh_raw', call_id: 'call_shell', action: { commands: [] }, status: 'in_progress',
  };
  const commandEvents: OpenAIResponsesStreamEventEx[] = [
    { type: 'response.shell_call_command.added', output_index: 0, command_index: 0, command: '' },
    { type: 'response.shell_call_command.delta', output_index: 0, command_index: 0, delta: 'ls', obfuscation: 'padding' },
    { type: 'response.shell_call_command.done', output_index: 0, command_index: 0, command: 'ls' },
  ];
  const shellEvents = normalizeAll([
    outputItemEvent('added', 0, shellItem),
    ...commandEvents,
    outputItemEvent('done', 0, { ...shellItem, status: 'completed' }),
  ]);
  expect(shellEvents.slice(1, 4)).toEqual(commandEvents);
});

test('restoreInputItemIds restores owned blob ids, leaves foreign items unchanged, and rejects conflicting ids', () => {
  const input: CanonicalOpenAIResponsesInputItem[] = [
    { type: 'reasoning', id: 'rs_public', summary: [], encrypted_content: wrapCopilotItemId('reasoning state', 'rs_raw') },
    { type: 'program', id: 'cm_public', call_id: 'call_program', code: 'return 1', fingerprint: wrapCopilotItemId('program state', 'cm_raw') },
    {
      type: 'agent_message',
      id: 'amsg_public',
      author: 'a',
      recipient: 'b',
      content: [
        { type: 'encrypted_content', encrypted_content: wrapCopilotItemId('one', 'amsg_raw') },
        { type: 'encrypted_content', encrypted_content: wrapCopilotItemId('two', 'amsg_raw') },
      ],
    },
    { type: 'compaction', id: 'cmp_public', encrypted_content: wrapCopilotItemId('compact state', 'cmp_raw') },
    { type: 'reasoning', id: 'rs_foreign', summary: [], encrypted_content: 'foreign state' },
    { type: 'message', id: 'msg_foreign', role: 'user', content: 'hello' },
  ];

  expect(restoreInputItemIds({ input }).input).toEqual([
    { type: 'reasoning', id: 'rs_raw', summary: [], encrypted_content: 'reasoning state' },
    { type: 'program', id: 'cm_raw', call_id: 'call_program', code: 'return 1', fingerprint: 'program state' },
    {
      type: 'agent_message',
      id: 'amsg_raw',
      author: 'a',
      recipient: 'b',
      content: [
        { type: 'encrypted_content', encrypted_content: 'one' },
        { type: 'encrypted_content', encrypted_content: 'two' },
      ],
    },
    { type: 'compaction', id: 'cmp_raw', encrypted_content: 'compact state' },
    { type: 'reasoning', id: 'rs_foreign', summary: [], encrypted_content: 'foreign state' },
    { type: 'message', id: 'msg_foreign', role: 'user', content: 'hello' },
  ]);

  expect(() => restoreInputItemIds({
    input: [{
      type: 'agent_message',
      id: 'amsg_public',
      author: 'a',
      recipient: 'b',
      content: [
        { type: 'encrypted_content', encrypted_content: wrapCopilotItemId('one', 'amsg_one') },
        { type: 'encrypted_content', encrypted_content: wrapCopilotItemId('two', 'amsg_two') },
      ],
    }],
  })).toThrow();
});

test('normalizeCompactionStreamEvent wraps compaction items consistently across frames without touching retained messages', () => {
  const compactResult: OpenAIResponsesCompactionResultEx = {
    id: 'resp_cmp',
    object: 'response.compaction',
    output: [
      { type: 'message', id: 'msg_retained', status: 'completed', role: 'assistant', content: [] },
      { type: 'context_compaction', id: 'cmp_raw', encrypted_content: 'compact state' },
    ],
  };

  const state = createStreamItemIdState();
  const normalized = openaiResponsesResultToEvents(
    compactResult as unknown as OpenAIResponsesResultEx,
    { genericOutputItems: true, terminal: 'response.completed' },
  ).map(frame => normalizeCompactionStreamEvent(frame.event, state));

  const terminal = eventAt(normalized, 'response.completed').response;
  expect('id' in terminal.output[0]! ? terminal.output[0]!.id : undefined).toBe('msg_retained');
  const compaction = terminal.output[1]!;
  if (!isOpenAIResponsesCompactionItem(compaction) || typeof compaction.encrypted_content !== 'string') {
    throw new Error('expected compaction item');
  }
  expect(compaction.id).toMatch(/^cmp_[0-9a-f]{32}$/);
  const addedCompaction = normalized.find(
    event => event.type === 'response.output_item.added' && event.output_index === 1,
  );
  const doneCompaction = normalized.find(
    event => event.type === 'response.output_item.done' && event.output_index === 1,
  );
  if (addedCompaction?.type !== 'response.output_item.added' || doneCompaction?.type !== 'response.output_item.done') {
    throw new Error('expected compaction lifecycle events');
  }
  expect(addedCompaction.item.id).toBe(compaction.id);
  expect(doneCompaction.item.id).toBe(compaction.id);
  expect(unwrapCopilotItemId(compaction.encrypted_content)).toMatchObject({
    kind: 'owned',
    value: 'compact state',
    id: 'cmp_raw',
  });
});

test('fails closed on unknown output types, type changes, missing carrier id, unknown envelopes, and early child events', () => {
  const unknownItem = { type: 'future_call', id: 'raw_future' } as unknown as OpenAIResponsesOutputItemEx;
  expect(() => normalizeAll([outputItemEvent('added', 0, unknownItem)])).toThrow();

  expect(() => normalizeAll([
    outputItemEvent('added', 0, { type: 'message', id: 'msg_raw', status: 'in_progress', role: 'assistant', content: [] }),
    outputItemEvent('done', 0, { type: 'reasoning', id: 'rs_raw', summary: [] }),
  ])).toThrow();

  const noIdCarrier = { type: 'reasoning', summary: [], encrypted_content: 'opaque state' } as unknown as OpenAIResponsesOutputItemEx;
  expect(() => normalizeAll([outputItemEvent('added', 0, noIdCarrier)])).toThrow();

  const unknownEnvelope = { type: 'response.future', item: { type: 'message', id: 'raw_future' } } as unknown as OpenAIResponsesStreamEventEx;
  expect(() => normalizeAll([unknownEnvelope])).toThrow();

  expect(() => normalizeAll([{
    type: 'response.output_text.delta',
    item_id: 'raw_message',
    output_index: 0,
    content_index: 0,
    delta: 'hello',
  }])).toThrow();

  // Unknown scalar extension event with item_id still gets rewritten.
  const msg: OpenAIResponsesOutputItemEx = { type: 'message', id: 'msg_raw', status: 'in_progress', role: 'assistant', content: [] };
  const ext = { type: 'response.future_delta', item_id: 'msg_raw', output_index: 0, delta: 'future' } as unknown as OpenAIResponsesStreamEventEx;
  const extEvents = normalizeAll([outputItemEvent('added', 0, msg), ext]);
  expect((extEvents[1] as unknown as { item_id: string }).item_id).toBe(eventAt(extEvents, 'response.output_item.added').item.id);
});

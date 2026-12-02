import { expect, test } from 'vitest';

import { type SseFrame } from '../../src/common/sse.ts';
import type { OpenAIResponsesResultEx, OpenAIResponsesStreamEventEx } from '../../src/openai-responses/index.ts';
import { OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE } from '../../src/openai-responses/reassemble.ts';
import { decodeOpenAIResponsesStream, type OpenAIResponsesSseFailureEvent } from '../../src/openai-responses/stream.ts';
import {
  collect,
  encodeSseFrames,
  errorAfterByteStream,
  hangingAfterByteStream,
  resultByteStream,
  sseByteStream,
  sseFrame,
} from '../common/test-utils.ts';

const decode = (...frames: SseFrame[]) => decodeOpenAIResponsesStream(sseByteStream(...frames));

const makeResponse = (status: OpenAIResponsesResultEx['status'], overrides: Partial<OpenAIResponsesResultEx> = {}): OpenAIResponsesResultEx => ({
  id: 'resp_fast',
  object: 'response',
  model: 'gpt-test',
  status,
  output: [
    {
      type: 'message',
      id: 'msg_fast',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'hello', annotations: [] }],
    },
  ],
  error: null,
  incomplete_details: null,
  usage: {
    input_tokens: 3,
    output_tokens: 2,
    total_tokens: 5,
  },
  ...overrides,
});

test('decodeOpenAIResponsesStream passes structured upstream events through unchanged and completes immediately on response.completed', async () => {
  const payload = encodeSseFrames(
    sseFrame(
      JSON.stringify({
        response: { ...makeResponse('in_progress'), output: [] },
        sequence_number: 0,
      }),
      'response.created',
    ),
    sseFrame(
      JSON.stringify({
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', role: 'assistant', content: [] },
        sequence_number: 1,
      }),
    ),
    sseFrame(
      JSON.stringify({
        type: 'response.output_text.delta',
        item_id: 'msg_1',
        output_index: 0,
        content_index: 0,
        delta: 'hello',
        sequence_number: 2,
      }),
    ),
    sseFrame(
      JSON.stringify({
        response: makeResponse('completed'),
        sequence_number: 3,
      }),
      'response.completed',
    ),
  );

  const hanging = hangingAfterByteStream(payload);
  const items = await collect(decodeOpenAIResponsesStream(hanging.stream));
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);
  expect(items.every(item => item.ok)).toBe(true);
  const sequenceNumbers = items.map(item => (item.ok ? item.value.sequence_number : undefined));
  expect(sequenceNumbers).toEqual([0, 1, 2, 3]);

  const rst = errorAfterByteStream(payload, { kind: 'transport' as const, cause: new Error('ECONNRESET') });
  expect(await collect(decodeOpenAIResponsesStream(rst.stream))).toEqual(items);
  expect(rst.pulls()).toBe(1);
  expect(rst.returned()).toBe(false);
});

test('decodeOpenAIResponsesStream emits response.incomplete with non-null error as Ok and completes immediately', async () => {
  const incomplete = makeResponse('incomplete', {
    incomplete_details: { reason: 'max_output_tokens' },
    error: { code: 'partial_warning', message: 'truncated output' },
  });
  const payload = encodeSseFrames(
    sseFrame(JSON.stringify({ type: 'response.created', response: { ...incomplete, status: 'in_progress', output: [], error: null, incomplete_details: null }, sequence_number: 0 })),
    sseFrame(JSON.stringify({ type: 'response.incomplete', response: incomplete, sequence_number: 1 })),
  );

  const hanging = hangingAfterByteStream(payload);
  const items = await collect(decodeOpenAIResponsesStream(hanging.stream));
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);
  expect(items.every(item => item.ok)).toBe(true);
  const events = items.map(item => (item.ok ? item.value : null)) as OpenAIResponsesStreamEventEx[];
  const terminal = events.at(-1);
  expect(terminal?.type).toBe('response.incomplete');
  expect(terminal && 'response' in terminal ? terminal.response : null).toEqual(incomplete);
});

test('decodeOpenAIResponsesStream yields paired error notification and response.failed as terminal protocol Err immediately', async () => {
  const error = { type: 'error', code: 'rate_limit_exceeded', param: 'model', message: 'Limit reached', sequence_number: 1, request_id: 'req_failed' };
  const failed = makeResponse('failed', { error: { code: 'rate_limit_exceeded', message: 'Limit reached' } });
  const failedEvent = { type: 'response.failed', response: failed, sequence_number: 2 };
  const payload = encodeSseFrames(
    sseFrame(JSON.stringify({ type: 'response.created', response: { ...failed, status: 'in_progress', output: [], error: null }, sequence_number: 0 })),
    sseFrame(JSON.stringify(error), 'error'),
    sseFrame(JSON.stringify(failedEvent)),
  );

  const hanging = hangingAfterByteStream(payload);
  const items = await collect(decodeOpenAIResponsesStream(hanging.stream));
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);
  expect(items).toHaveLength(2);
  expect(items[0]?.ok).toBe(true);
  const err = items[1]!;
  expect(err.ok).toBe(false);
  if (!err.ok) {
    expect(err.error.kind).toBe('protocol');
    expect(err.error.event as OpenAIResponsesSseFailureEvent).toEqual({
      notification: error,
      failed: failedEvent,
    });
    expect((err.error.cause as Error).message).toContain('Limit reached');
  }
});

test('decodeOpenAIResponsesStream yields standalone error notification on EOF or before completed terminal as Err', async () => {
  const error = { type: 'error', code: 'server_error', message: 'notice', param: null, sequence_number: 1 };
  const eofItems = await collect(decode(
    sseFrame(JSON.stringify(error), 'error'),
  ));
  expect(eofItems).toHaveLength(1);
  const eofErr = eofItems[0]!;
  expect(eofErr.ok).toBe(false);
  if (!eofErr.ok) {
    expect(eofErr.error.event as OpenAIResponsesSseFailureEvent).toEqual({ notification: error });
    expect(eofErr.error.eventName).toBe('error');
  }

  const completed = makeResponse('completed');
  const beforeCompleted = await collect(decode(
    sseFrame(JSON.stringify({ response: { ...completed, status: 'in_progress', output: [] }, sequence_number: 0 }), 'response.created'),
    sseFrame(JSON.stringify(error), 'error'),
    sseFrame(JSON.stringify({ response: completed, sequence_number: 2 }), 'response.completed'),
  ));
  expect(beforeCompleted).toHaveLength(2);
  expect(beforeCompleted[0]?.ok).toBe(true);
  const err = beforeCompleted[1]!;
  expect(err.ok).toBe(false);
  if (!err.ok) {
    expect(err.error.event as OpenAIResponsesSseFailureEvent).toEqual({ notification: error });
  }
});

test('decodeOpenAIResponsesStream ignores [DONE], filters pings, and expands fast-path completions monotonically', async () => {
  const completed = makeResponse('completed');
  const items = await collect(decode(
    sseFrame(JSON.stringify({ response: { ...completed, status: 'in_progress', output: [] }, sequence_number: 0 }), 'response.created'),
    sseFrame('[DONE]'),
    sseFrame(JSON.stringify({}), 'ping'),
    sseFrame(JSON.stringify({ response: { ...completed, status: 'in_progress', output: [] }, sequence_number: 1 }), 'response.in_progress'),
    sseFrame(JSON.stringify({ type: 'ping' })),
    sseFrame(JSON.stringify({ response: completed, sequence_number: 2 }), 'response.completed'),
  ));

  expect(items.every(item => item.ok)).toBe(true);
  const events = items.map(item => (item.ok ? item.value : null)) as OpenAIResponsesStreamEventEx[];
  expect(events.map(event => event.type)).toEqual([
    'response.created',
    'response.in_progress',
    'response.output_item.added',
    'response.content_part.added',
    'response.output_text.delta',
    'response.output_text.done',
    'response.content_part.done',
    'response.output_item.done',
    'response.completed',
  ]);
  expect(events.map(event => event.sequence_number)).toEqual(events.map((_, index) => index));
});

test('decodeOpenAIResponsesStream yields missing terminal Err on EOF without terminal (even after [DONE]) and propagates transport Err', async () => {
  const missing = await collect(decode(
    sseFrame(JSON.stringify({ type: 'response.created', response: { ...makeResponse('in_progress'), output: [] }, sequence_number: 0 })),
    sseFrame('[DONE]'),
  ));
  expect(missing).toHaveLength(2);
  expect(missing[0]?.ok).toBe(true);
  const err = missing[1]!;
  expect(err.ok).toBe(false);
  if (!err.ok) {
    expect(err.error.kind).toBe('protocol');
    expect((err.error.cause as Error).message).toBe(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
  }

  const transportError = { kind: 'transport' as const, cause: new Error('dropped') };
  const transportItems = await collect(decodeOpenAIResponsesStream(resultByteStream([
    { ok: false, error: transportError },
  ])));
  expect(transportItems).toEqual([{ ok: false, error: transportError }]);
});

test('decodeOpenAIResponsesStream resolves pending error notification on [DONE], transport Err, ping + response.failed, and unrelated events', async () => {
  const error = { type: 'error', code: 'server_error', message: 'upstream notice', param: null, sequence_number: 1 };

  const donePayload = encodeSseFrames(
    sseFrame(JSON.stringify(error), 'error'),
    sseFrame('[DONE]'),
  );
  const hanging = hangingAfterByteStream(donePayload);
  const doneItems = await collect(decodeOpenAIResponsesStream(hanging.stream));
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);
  expect(doneItems).toHaveLength(1);
  const doneErr = doneItems[0]!;
  expect(doneErr.ok).toBe(false);
  if (!doneErr.ok) {
    expect(doneErr.error.kind).toBe('protocol');
    expect(doneErr.error.event as OpenAIResponsesSseFailureEvent).toEqual({ notification: error });
    expect(doneErr.error.eventName).toBe('error');
  }

  const afterErrorTransport = errorAfterByteStream(
    encodeSseFrames(sseFrame(JSON.stringify(error), 'error')),
    { kind: 'transport' as const, cause: new Error('ECONNRESET') },
  );
  const transportItems = await collect(decodeOpenAIResponsesStream(afterErrorTransport.stream));
  expect(afterErrorTransport.returned()).toBe(false);
  expect(transportItems).toHaveLength(1);
  const transportErr = transportItems[0]!;
  expect(transportErr.ok).toBe(false);
  if (!transportErr.ok) {
    expect(transportErr.error.kind).toBe('protocol');
    if (transportErr.error.kind === 'protocol') {
      expect(transportErr.error.event as OpenAIResponsesSseFailureEvent).toEqual({ notification: error });
      expect(transportErr.error.eventName).toBe('error');
    }
  }

  const failed = makeResponse('failed', { error: { code: 'server_error', message: 'paired failure' } });
  const failedEvent = { type: 'response.failed', response: failed, sequence_number: 2 };
  const pingPaired = await collect(decode(
    sseFrame(JSON.stringify(error), 'error'),
    sseFrame(JSON.stringify({}), 'ping'),
    sseFrame(JSON.stringify({ type: 'ping' })),
    sseFrame(JSON.stringify(failedEvent), 'response.failed'),
  ));
  expect(pingPaired).toHaveLength(1);
  const pingErr = pingPaired[0]!;
  expect(pingErr.ok).toBe(false);
  if (!pingErr.ok) {
    expect(pingErr.error.kind).toBe('protocol');
    expect(pingErr.error.event as OpenAIResponsesSseFailureEvent).toEqual({
      notification: error,
      failed: failedEvent,
    });
    expect(pingErr.error.eventName).toBe('response.failed');
  }

  const unrelatedPayload = encodeSseFrames(
    sseFrame(JSON.stringify(error), 'error'),
    sseFrame(JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'ignored' })),
  );
  const unrelatedHanging = hangingAfterByteStream(unrelatedPayload);
  const unrelatedItems = await collect(decodeOpenAIResponsesStream(unrelatedHanging.stream));
  expect(unrelatedHanging.pulls()).toBe(1);
  expect(unrelatedHanging.returned()).toBe(false);
  expect(unrelatedItems).toHaveLength(1);
  const unrelatedErr = unrelatedItems[0]!;
  expect(unrelatedErr.ok).toBe(false);
  if (!unrelatedErr.ok) {
    expect(unrelatedErr.error.kind).toBe('protocol');
    expect(unrelatedErr.error.event as OpenAIResponsesSseFailureEvent).toEqual({ notification: error });
    expect(unrelatedErr.error.eventName).toBe('error');
  }
});

test('decodeOpenAIResponsesStream accepts structured terminals omitting output or status while rejecting failed status', async () => {
  const structuredOmitted = await collect(decode(
    sseFrame(JSON.stringify({ type: 'response.created', response: { ...makeResponse('in_progress'), output: [] }, sequence_number: 0 })),
    sseFrame(JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] }, sequence_number: 1 })),
    sseFrame(JSON.stringify({ type: 'response.completed', response: { id: 'resp_omitted', object: 'response', model: 'gpt-test', error: null }, sequence_number: 2 })),
  ));
  expect(structuredOmitted.every(item => item.ok)).toBe(true);
  expect(structuredOmitted).toHaveLength(3);

  const structuredNullOutput = await collect(decode(
    sseFrame(JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] }, sequence_number: 0 })),
    sseFrame(JSON.stringify({ type: 'response.completed', response: { id: 'resp_null_output', object: 'response', model: 'gpt-test', output: null }, sequence_number: 1 })),
  ));
  expect(structuredNullOutput.every(item => item.ok)).toBe(true);
  expect(structuredNullOutput).toHaveLength(2);

  const failedStatusOnCompleted = await collect(decode(
    sseFrame(JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] }, sequence_number: 0 })),
    sseFrame(JSON.stringify({ type: 'response.completed', response: { id: 'resp_bad', object: 'response', model: 'gpt-test', status: 'failed' }, sequence_number: 1 })),
  ));
  expect(failedStatusOnCompleted).toHaveLength(2);
  expect(failedStatusOnCompleted[1]?.ok).toBe(false);
});

test('decodeOpenAIResponsesStream expands fast-path terminals with omitted status, encrypted-only reasoning, and unknown content part types', async () => {
  const { status: _omittedStatus, ...baseWithoutStatus } = makeResponse('completed', {
    output: [
      {
        type: 'reasoning',
        id: 'rs_encrypted',
        encrypted_content: 'enc_blob',
      } as unknown as OpenAIResponsesResultEx['output'][number],
      {
        type: 'reasoning',
        id: 'rs_null_summary',
        summary: null,
        encrypted_content: 'enc_blob_2',
      } as unknown as OpenAIResponsesResultEx['output'][number],
      {
        type: 'message',
        id: 'msg_unknown_part',
        status: 'completed',
        role: 'assistant',
        content: [
          { type: 'future_widget', widget_id: 'w_1' } as unknown as { type: 'output_text'; text: string; annotations: [] },
        ],
      },
    ],
  });

  const completedItems = await collect(decode(
    sseFrame(JSON.stringify({ response: baseWithoutStatus }), 'response.completed'),
  ));
  expect(completedItems.every(item => item.ok)).toBe(true);
  const completedEvents = completedItems.map(item => (item.ok ? item.value : null)) as OpenAIResponsesStreamEventEx[];
  expect(completedEvents.map(event => event.type)).toEqual([
    'response.created',
    'response.in_progress',
    'response.output_item.added',
    'response.output_item.done',
    'response.output_item.added',
    'response.output_item.done',
    'response.output_item.added',
    'response.content_part.added',
    'response.content_part.done',
    'response.output_item.done',
    'response.completed',
  ]);
  const addedPart = completedEvents.find(event => event.type === 'response.content_part.added');
  expect(addedPart && 'part' in addedPart ? addedPart.part : undefined).toEqual({
    type: 'future_widget',
    widget_id: 'w_1',
  });

  const incompleteItems = await collect(decode(
    sseFrame(JSON.stringify({ response: { ...baseWithoutStatus, incomplete_details: { reason: 'max_output_tokens' } } }), 'response.incomplete'),
  ));
  expect(incompleteItems.every(item => item.ok)).toBe(true);
  const incompleteTerminal = incompleteItems.at(-1);
  expect(incompleteTerminal?.ok && incompleteTerminal.value.type).toBe('response.incomplete');
});

test('decodeOpenAIResponsesStream normalizes omitted and null response.output on fast-path response.incomplete terminals', async () => {
  const { output: _omitted, ...incompleteWithoutOutput } = makeResponse('incomplete', {
    incomplete_details: { reason: 'max_output_tokens' },
  });
  const created = {
    type: 'response.created',
    response: { ...incompleteWithoutOutput, status: 'in_progress', output: [], incomplete_details: null },
    sequence_number: 0,
  };

  for (const terminalResponse of [
    incompleteWithoutOutput,
    { ...incompleteWithoutOutput, output: null },
  ]) {
    const items = await collect(decode(
      sseFrame(JSON.stringify(created), 'response.created'),
      sseFrame(JSON.stringify({ type: 'response.incomplete', response: terminalResponse }), 'response.incomplete'),
    ));
    expect(items.every(item => item.ok)).toBe(true);
    const events = items.map(item => (item.ok ? item.value : null)) as OpenAIResponsesStreamEventEx[];
    expect(events.map(event => event.type)).toEqual([
      'response.created',
      'response.in_progress',
      'response.incomplete',
    ]);
    const terminal = events.at(-1);
    expect(terminal?.type).toBe('response.incomplete');
    expect(terminal && 'response' in terminal ? terminal.response.output : undefined).toEqual([]);
  }
});

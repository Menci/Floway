import { expect, test } from 'vitest';

import { decodeAnthropicMessagesStream } from '../../src/anthropic-messages/stream.ts';
import { ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE } from '../../src/anthropic-messages/to-result.ts';
import {
  collect,
  encodeSseFrames,
  errorAfterByteStream,
  hangingAfterByteStream,
  resultByteStream,
  sseByteStream,
  sseFrame,
} from '../common/test-utils.ts';

const messageStart = {
  type: 'message_start',
  message: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [],
    stop_reason: null,
    stop_details: null,
    container: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 0 },
  },
};

const messageStop = { type: 'message_stop' };

test('decodeAnthropicMessagesStream completes immediately on message_stop without waiting for transport EOF or post-completion errors', async () => {
  const payload = encodeSseFrames(
    sseFrame(JSON.stringify(messageStart), 'message_start'),
    sseFrame(JSON.stringify(messageStop), 'message_stop'),
  );

  const hanging = hangingAfterByteStream(payload);
  expect(await collect(decodeAnthropicMessagesStream(hanging.stream))).toEqual([
    { ok: true, value: messageStart },
    { ok: true, value: messageStop },
  ]);
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);

  const rst = errorAfterByteStream(payload, { kind: 'transport' as const, cause: new Error('ECONNRESET') });
  expect(await collect(decodeAnthropicMessagesStream(rst.stream))).toEqual([
    { ok: true, value: messageStart },
    { ok: true, value: messageStop },
  ]);
  expect(rst.pulls()).toBe(1);
  expect(rst.returned()).toBe(false);
});

test('decodeAnthropicMessagesStream ignores [DONE] and requires message_stop', async () => {
  const withDoneBeforeStop = await collect(decodeAnthropicMessagesStream(sseByteStream(
    sseFrame(JSON.stringify(messageStart), 'message_start'),
    sseFrame('[DONE]'),
    sseFrame(JSON.stringify(messageStop), 'message_stop'),
  )));
  expect(withDoneBeforeStop).toEqual([
    { ok: true, value: messageStart },
    { ok: true, value: messageStop },
  ]);

  const missingStop = await collect(decodeAnthropicMessagesStream(sseByteStream(
    sseFrame(JSON.stringify(messageStart), 'message_start'),
    sseFrame('[DONE]'),
  )));
  expect(missingStop).toHaveLength(2);
  expect(missingStop[0]).toEqual({ ok: true, value: messageStart });
  const err = missingStop[1]!;
  expect(err.ok).toBe(false);
  if (!err.ok) {
    expect(err.error.kind).toBe('protocol');
    expect((err.error.cause as Error).message).toBe(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
  }
});

test('decodeAnthropicMessagesStream yields wire error events and malformed JSON as terminal protocol Err', async () => {
  const wireError = {
    type: 'error',
    error: { type: 'overloaded_error', message: 'Overloaded' },
  };
  const errorItems = await collect(decodeAnthropicMessagesStream(sseByteStream(
    sseFrame(JSON.stringify(wireError), 'error'),
  )));
  expect(errorItems).toHaveLength(1);
  const firstError = errorItems[0]!;
  expect(firstError.ok).toBe(false);
  if (!firstError.ok) {
    expect(firstError.error.kind).toBe('protocol');
    expect(firstError.error.event).toEqual(wireError);
    expect(firstError.error.eventName).toBe('error');
    expect((firstError.error.cause as Error).message).toContain('Overloaded');
  }

  const malformedItems = await collect(decodeAnthropicMessagesStream(sseByteStream(
    sseFrame('not json', 'message_delta'),
  )));
  expect(malformedItems).toHaveLength(1);
  const malformed = malformedItems[0]!;
  expect(malformed.ok).toBe(false);
  if (!malformed.ok) {
    expect(malformed.error.kind).toBe('protocol');
    expect((malformed.error.cause as Error).message).toContain('message_delta');
  }

  const invalidFieldItems = await collect(decodeAnthropicMessagesStream(sseByteStream(
    sseFrame(JSON.stringify({ type: 'message_start', message: 'bad' }), 'message_start'),
  )));
  expect(invalidFieldItems).toHaveLength(1);
  expect(invalidFieldItems[0]?.ok).toBe(false);
});

test('decodeAnthropicMessagesStream propagates transport Err before message_stop', async () => {
  const transportError = { kind: 'transport' as const, cause: new Error('read failed') };
  const items = await collect(decodeAnthropicMessagesStream(resultByteStream([
    { ok: true, value: encodeSseFrames(sseFrame(JSON.stringify(messageStart), 'message_start')) },
    { ok: false, error: transportError },
  ])));
  expect(items).toEqual([
    { ok: true, value: messageStart },
    { ok: false, error: transportError },
  ]);
});

test('decodeAnthropicMessagesStream falls back to the SSE event header when data.type is omitted', async () => {
  const items = await collect(decodeAnthropicMessagesStream(sseByteStream(
    sseFrame(JSON.stringify(messageStart), 'message_start'),
    sseFrame('{}', 'ping'),
    sseFrame('{}', 'message_stop'),
  )));
  expect(items).toEqual([
    { ok: true, value: messageStart },
    { ok: true, value: { type: 'ping' } },
    { ok: true, value: { type: 'message_stop' } },
  ]);
});

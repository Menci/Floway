import { expect, test } from 'vitest';

import { decodeAnthropicMessagesStream, parseAnthropicMessagesStream } from '../../src/anthropic-messages/stream.ts';
import { ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE } from '../../src/anthropic-messages/to-result.ts';
import { sseByteStream, sseFrame, sseFrameBody } from '../common/test-utils.ts';
import type { Result } from '@floway-dev/pipeline';
import { assertRejects } from '@floway-dev/test-utils';

const collect = async <T>(events: AsyncIterable<T>): Promise<T[]> => {
  const collected: T[] = [];
  for await (const event of events) collected.push(event);
  return collected;
};

test('parseAnthropicMessagesStream rejects malformed Anthropic Messages SSE JSON', async () => {
  await assertRejects(
    async () => {
      await collect(parseAnthropicMessagesStream(sseFrameBody(
        sseFrame('not json', 'message_delta'),
      )));
    },
    Error,
  );
});

test.each([
  ['message_start', 'message'],
  ['content_block_start', 'content_block'],
  ['content_block_delta', 'delta'],
  ['message_delta', 'delta'],
])('Anthropic Messages rejects a malformed %s object before emitting a typed event', async (type, field) => {
  const event = { type, [field]: null };
  const body = sseByteStream(sseFrame(JSON.stringify(event), type), sseFrame('{"type":"message_stop"}'));
  expect(await collect(decodeAnthropicMessagesStream(body))).toMatchObject([
    {
      ok: false,
      error: { kind: 'protocol', event, eventName: type, cause: { cause: null, message: expect.stringContaining(`${type}.${field}`) } },
    },
  ]);
});

test('Anthropic Messages turns malformed wire JSON into a terminal protocol error without yielding further items', async () => {
  const body = sseByteStream(sseFrame('not json', 'message_delta'), sseFrame('{"type":"message_stop"}'));
  expect(await collect(decodeAnthropicMessagesStream(body))).toMatchObject([
    {
      ok: false,
      error: { kind: 'protocol', eventName: 'message_delta', cause: { cause: expect.any(SyntaxError) } },
    },
  ]);
});

test('Anthropic Messages requires message_stop before EOF and observes late transport failures', async () => {
  const missingStop = sseByteStream(sseFrame('{"type":"ping"}'), sseFrame('[DONE]'));
  expect(await collect(decodeAnthropicMessagesStream(missingStop))).toMatchObject([
    { ok: true, value: { type: 'ping' } },
    { ok: false, error: { kind: 'protocol', cause: { message: ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE } } },
  ]);

  const failure = { kind: 'transport', cause: new Error('reset') };
  const lateFailure = async function* (): AsyncGenerator<Result<Uint8Array, typeof failure>> {
    yield* sseByteStream(sseFrame('{"type":"message_stop"}', 'message_stop'));
    yield { ok: false, error: failure };
  };
  const decoded = await collect(decodeAnthropicMessagesStream(lateFailure()));
  expect(decoded).toEqual([
    { ok: true, value: { type: 'message_stop' } },
    { ok: false, error: failure },
  ]);
});

test.each([
  { label: 'missing type', event: { message: null }, eventName: 'message_start', cause: undefined },
  { label: 'empty type', event: { type: '' }, eventName: undefined, cause: '' },
  { label: 'non-string type', event: { type: 42 }, eventName: undefined, cause: 42 },
])('Anthropic Messages rejects an event with $label before yielding further items', async ({ event, eventName, cause }) => {
  const body = sseByteStream(sseFrame(JSON.stringify(event), eventName), sseFrame('{"type":"message_stop"}'));
  expect(await collect(decodeAnthropicMessagesStream(body))).toMatchObject([
    {
      ok: false,
      error: {
        kind: 'protocol',
        event,
        ...(eventName === undefined ? {} : { eventName }),
        cause: { cause, message: expect.stringContaining('event type') },
      },
    },
  ]);
});

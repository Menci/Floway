import { test } from 'vitest';

import { decodeAnthropicMessagesStream, parseAnthropicMessagesStream } from '../../src/anthropic-messages/stream.ts';
import { decodeSSEFrames, streamErr, streamOk, type StreamResult } from '../../src/common/decode-stream.ts';
import type { SseFrame } from '../../src/common/sse.ts';
import { collectAsync, formatSseFrames, hangingSseFrames, sseFrame, sseFrameBody, sseFrames } from '../common/test-utils.ts';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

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

test('decodeAnthropicMessagesStream completes immediately on message_stop or [DONE] without waiting for EOF and calls onSseFrame', async () => {
  const ping = { type: 'ping' as const };
  const stop = { type: 'message_stop' as const };
  const observed: SseFrame[] = [];

  const stopItems = await collectAsync(decodeAnthropicMessagesStream(
    hangingSseFrames(formatSseFrames(
      sseFrame(JSON.stringify(ping), 'ping'),
      sseFrame(JSON.stringify(stop), 'message_stop'),
    )),
    { onSseFrame: frame => { observed.push(frame); } },
  ));

  assertEquals(stopItems, [streamOk(ping), streamOk(stop)]);
  assertEquals(observed, [
    sseFrame(JSON.stringify(ping), 'ping'),
    sseFrame(JSON.stringify(stop), 'message_stop'),
  ]);

  const doneItems = await collectAsync(decodeAnthropicMessagesStream(
    hangingSseFrames(formatSseFrames(
      sseFrame(JSON.stringify(ping), 'ping'),
      sseFrame('[DONE]'),
    )),
  ));
  assertEquals(doneItems, [streamOk(ping)]);
});

test('decodeAnthropicMessagesStream emits event: error as a typed Ok event without waiting for EOF and allows normal EOF before message_stop', async () => {
  const errorEvent = {
    type: 'error' as const,
    error: { type: 'overloaded_error', message: 'Overloaded' },
  };
  const errorItems = await collectAsync(decodeAnthropicMessagesStream(
    hangingSseFrames(formatSseFrames(sseFrame(JSON.stringify(errorEvent), 'error'))),
  ));
  assertEquals(errorItems, [streamOk(errorEvent)]);

  const ping = { type: 'ping' as const };
  const eofItems = await collectAsync(decodeAnthropicMessagesStream(
    sseFrames(formatSseFrames(sseFrame(JSON.stringify(ping), 'ping'))),
  ));
  assertEquals(eofItems, [streamOk(ping)]);
});

test('decodeAnthropicMessagesStream emits terminal Err on malformed JSON, transport failure, and abort-first', async () => {
  const ping = { type: 'ping' as const };
  const malformed = await collectAsync(decodeAnthropicMessagesStream(sseFrames(
    formatSseFrames(sseFrame(JSON.stringify(ping), 'ping'), sseFrame('not json', 'message_delta'), sseFrame('{"type":"message_stop"}', 'message_stop')),
  )));
  assertEquals(malformed.length, 2);
  assertEquals(malformed[0], streamOk(ping));
  assertEquals(malformed[1]?.ok === false && malformed[1].error.kind === 'parse', true);

  const transportError = new Error('reset');
  assertEquals(
    await collectAsync(decodeAnthropicMessagesStream(sseFrames(
      formatSseFrames(sseFrame(JSON.stringify(ping), 'ping')),
      streamErr(transportError),
    ))),
    [streamOk(ping), streamErr({ kind: 'transport', error: transportError })],
  );

  const abortTransport = new AbortController();
  const abortedSource = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(ping), 'ping'))));
    abortTransport.abort('cancelled');
    yield streamErr(new Error('network error'));
  })();
  assertEquals(
    await collectAsync(decodeAnthropicMessagesStream(decodeSSEFrames(abortedSource), { signal: abortTransport.signal })),
    [streamOk(ping), streamErr({ kind: 'aborted', reason: 'cancelled' })],
  );

  const abortAfterStop = new AbortController();
  const stop = { type: 'message_stop' as const };
  const completedBeforeAbort = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(stop), 'message_stop'))));
    abortAfterStop.abort('late');
  })();
  assertEquals(
    await collectAsync(decodeAnthropicMessagesStream(decodeSSEFrames(completedBeforeAbort), { signal: abortAfterStop.signal })),
    [streamOk(stop)],
  );
});

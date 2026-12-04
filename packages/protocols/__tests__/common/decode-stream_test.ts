import { test } from 'vitest';

import { byteChunks, collectAsync, hangingByteChunks } from './test-utils.ts';
import {
  decodeSSEFrames,
  decodeTargetStreamFrames,
  streamErr,
  streamOk,
  type ProtocolStreamError,
  type StreamResult,
} from '../../src/common/decode-stream.ts';
import { type SseFrame, sseFrame, sseRawFrame } from '../../src/common/sse.ts';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

test('decodeSSEFrames decodes split multi-byte UTF-8 and flushes a trailing data line without a blank line', async () => {
  const full = new TextEncoder().encode('event: message_delta\ndata: 你好');
  const split = full.length - 2;

  const frames = await collectAsync(decodeSSEFrames(byteChunks(
    full.subarray(0, split),
    full.subarray(split),
  )));

  assertEquals(frames, [
    streamOk(sseFrame('你好', 'message_delta')),
  ]);
});

test('decodeSSEFrames keeps pretty-printed bare JSON bodies as one raw frame across LF and CRLF', async () => {
  const chunk = '{"candidates":[{"index":0}]}';
  const error = '{\n  "error": {\n    "code": 503,\n    "message": "overloaded",\n    "status": "UNAVAILABLE"\n  }\n}';

  for (const newline of ['\n', '\r\n']) {
    const body = `data: ${chunk}${newline}${newline}${error.replaceAll('\n', newline)}${newline}`;
    const frames = await collectAsync(decodeSSEFrames(byteChunks(body)));
    assertEquals(frames, [
      streamOk(sseFrame(chunk)),
      streamOk(sseRawFrame(error)),
    ]);
  }
});

test('decodeSSEFrames emits transport Err when not aborted and yields nothing after Err', async () => {
  const transportError = new Error('socket reset');
  let readAfterErr = false;
  const source = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode('data: first\n\n'));
    yield streamErr(transportError);
    readAfterErr = true;
    yield streamOk(new TextEncoder().encode('data: unreachable\n\n'));
  })();

  const frames = await collectAsync(decodeSSEFrames(source));

  assertEquals(readAfterErr, false);
  assertEquals(frames, [
    streamOk(sseFrame('first')),
    streamErr<ProtocolStreamError<Error>>({ kind: 'transport', error: transportError }),
  ]);
});

test('decodeSSEFrames applies abort-first: pre-aborted, transport Err while aborted, and clean EOF while aborted', async () => {
  const preAborted = new AbortController();
  preAborted.abort('cancelled-before-start');
  assertEquals(
    await collectAsync(decodeSSEFrames(hangingByteChunks('data: never\n\n'), { signal: preAborted.signal })),
    [streamErr({ kind: 'aborted', reason: 'cancelled-before-start' })],
  );

  const midAbort = new AbortController();
  const sourceWithErr = (async function* (): AsyncGenerator<StreamResult<Uint8Array, string>> {
    yield streamOk(new TextEncoder().encode('data: ok\n\n'));
    midAbort.abort('client-disconnected');
    yield streamErr('underlying-tcp-reset');
    yield streamOk(new TextEncoder().encode('data: unreachable\n\n'));
  })();
  assertEquals(
    await collectAsync(decodeSSEFrames(sourceWithErr, { signal: midAbort.signal })),
    [
      streamOk(sseFrame('ok')),
      streamErr({ kind: 'aborted', reason: 'client-disconnected' }),
    ],
  );

  const lateAbort = new AbortController();
  const cleanSource = (async function* (): AsyncGenerator<StreamResult<Uint8Array, string>> {
    yield streamOk(new TextEncoder().encode('data: complete\n\n'));
    lateAbort.abort('late-teardown');
  })();
  assertEquals(
    await collectAsync(decodeSSEFrames(cleanSource, { signal: lateAbort.signal })),
    [streamOk(sseFrame('complete'))],
  );
});

test('decodeSSEFrames propagates a live panic thrown by the underlying byte source', async () => {
  const panic = new TypeError('unexpected producer bug');
  const panicking = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode('data: ok\n\n'));
    throw panic;
  })();

  await assertRejects(
    async () => {
      await collectAsync(decodeSSEFrames(panicking));
    },
    TypeError,
    'unexpected producer bug',
  );
});

test('decodeTargetStreamFrames parses JSON objects, honors onRawFrame/onSseFrame, and stops on parse Err', async () => {
  const observedSse: SseFrame[] = [];
  const raw = '{"error":{"code":500}}';
  const input = decodeSSEFrames(byteChunks(
    'data: \n\n',
    'event: ping\ndata: {"type":"ping"}\n\n',
    `${raw}\n\n`,
    'data: [DONE]\n\n',
  ));

  const decoded = await collectAsync(decodeTargetStreamFrames<Record<string, unknown>>(input, {
    protocol: 'Test',
    onRawFrame: true,
    onSseFrame: frame => { observedSse.push(frame); },
  }));

  assertEquals(observedSse, [
    sseFrame(''),
    sseFrame('{"type":"ping"}', 'ping'),
    sseFrame('[DONE]'),
  ]);
  assertEquals(decoded, [
    streamOk({ type: 'sse-json', data: { type: 'ping' }, frame: sseFrame('{"type":"ping"}', 'ping') }),
    streamOk({ type: 'sse-raw', data: { error: { code: 500 } }, frame: sseRawFrame(raw) }),
    streamOk({ type: 'done' }),
  ]);
});

test('decodeTargetStreamFrames rejects malformed and non-object JSON with terminal parse Err or aborted Err', async () => {
  const malformed = await collectAsync(decodeTargetStreamFrames(
    decodeSSEFrames(byteChunks('data: {"ok":1}\n\ndata: {bad\n\ndata: {"after":2}\n\n')),
    { protocol: 'Test', malformedJsonEventName: 'message' },
  ));
  assertEquals(malformed.length, 2);
  assertEquals(malformed[0], streamOk({ type: 'sse-json', data: { ok: 1 }, frame: sseFrame('{"ok":1}') }));
  assertEquals(malformed[1]?.ok, false);
  if (!malformed[1]!.ok) {
    assertEquals(malformed[1]!.error.kind, 'parse');
    if (malformed[1]!.error.kind === 'parse') {
      assertEquals(malformed[1]!.error.raw, '{bad');
      assertEquals(malformed[1]!.error.message.includes('for event "message"'), true);
      assertEquals(malformed[1]!.error.cause instanceof SyntaxError, true);
    }
  }

  const nonObject = await collectAsync(decodeTargetStreamFrames(
    decodeSSEFrames(byteChunks('data: null\n\ndata: {"after":true}\n\n')),
    { protocol: 'Test' },
  ));
  assertEquals(nonObject, [
    streamErr({
      kind: 'parse',
      message: 'Malformed upstream Test SSE JSON: expected JSON object',
      raw: 'null',
    }),
  ]);

  const controller = new AbortController();
  const abortedParse = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode('data: {"ok":1}\n\n'));
    controller.abort('aborted-mid-frame');
    yield streamOk(new TextEncoder().encode('data: {truncated'));
  })();
  assertEquals(
    await collectAsync(decodeTargetStreamFrames(decodeSSEFrames(abortedParse, { signal: controller.signal }), {
      protocol: 'Test',
      signal: controller.signal,
    })),
    [
      streamOk({ type: 'sse-json', data: { ok: 1 }, frame: sseFrame('{"ok":1}') }),
      streamErr({ kind: 'aborted', reason: 'aborted-mid-frame' }),
    ],
  );
});

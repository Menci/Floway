import { expect, test } from 'vitest';

import { collect as collectItems, hangingAfterByteStream, resultByteStream } from './test-utils.ts';
import { parseSseFrames, parseSSEStream } from '../../src/common/parse-sse.ts';
import { assertEquals } from '@floway-dev/test-utils';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });

  return { promise, resolve };
};

const waitForMicrotasks = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const cancelStateWithin = async (promise: Promise<void>, timeoutMs: number): Promise<'canceled' | 'pending'> => {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => 'canceled' as const),
      new Promise<'pending'>(resolve => {
        timeoutId = setTimeout(() => resolve('pending'), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
};

const collect = async (text: string) => {
  const frames = [];
  for await (const frame of parseSSEStream(new Response(text).body!)) {
    frames.push(frame);
  }
  return frames;
};

test('parseSSEStream flushes a final data line without a trailing newline', async () => {
  assertEquals(await collect('event: message_delta\ndata: not json'), [
    {
      type: 'sse',
      event: 'message_delta',
      data: 'not json',
    },
  ]);
});

test('parseSSEStream cancels a pending reader when its signal aborts', async () => {
  const upstreamCanceled = deferred<void>();
  let upstreamController!: ReadableStreamDefaultController<Uint8Array>;
  const downstreamAbortController = new AbortController();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      upstreamController = controller;
    },
    cancel() {
      upstreamCanceled.resolve();
    },
  });
  const iterator = parseSSEStream(body, {
    signal: downstreamAbortController.signal,
  });
  const pendingNext = iterator.next();

  try {
    await waitForMicrotasks();
    downstreamAbortController.abort();

    const cancelState = await cancelStateWithin(upstreamCanceled.promise, 20);

    assertEquals(cancelState, 'canceled');
    assertEquals(await pendingNext, { done: true, value: undefined });
  } finally {
    try {
      upstreamController.close();
    } catch {
      // The stream is already canceled in the passing path.
    }
    await iterator.return(undefined).catch(() => {});
  }
});

test('parseSSEStream keeps a pretty-printed bare JSON body as one raw frame', async () => {
  // Google's error bodies are indented across lines, and continuation lines
  // such as `  "code": 503,` would otherwise parse as unknown fields.
  const chunk = '{"candidates":[{"index":0}]}';
  const error = '{\n  "error": {\n    "code": 503,\n    "message": "overloaded",\n    "status": "UNAVAILABLE"\n  }\n}';
  for (const newline of ['\n', '\r\n']) {
    const frames: { kind: string; data: string }[] = [];
    const body = `data: ${chunk}${newline}${newline}${error.replaceAll('\n', newline)}${newline}`;
    for await (const frame of parseSSEStream(new Response(body).body!)) {
      frames.push({ kind: frame.type, data: frame.data });
    }
    assertEquals(frames, [
      { kind: 'sse', data: chunk },
      { kind: 'sse-raw', data: error },
    ]);
  }
});

const encoder = new TextEncoder();

test('parseSseFrames decodes split multi-byte UTF-8, BOM, line endings, keepalives, bare JSON, and unflushed EOF lines', async () => {
  const emojiBytes = encoder.encode('😀');
  const splitUtf8 = await collectItems(parseSseFrames(resultByteStream([
    { ok: true, value: new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('event: delta\rdata: "A'), ...emojiBytes.slice(0, 2)]) },
    { ok: true, value: new Uint8Array([...emojiBytes.slice(2), ...encoder.encode('B"\r\r\n\ndata: second\r\n\r\ndata: trailing')]) },
  ])));
  expect(splitUtf8).toEqual([
    { ok: true, value: { type: 'sse', event: 'delta', data: '"A😀B"' } },
    { ok: true, value: { type: 'sse', data: 'second' } },
    { ok: true, value: { type: 'sse', data: 'trailing' } },
  ]);

  const bareJson = '{\n  "error": {\n    "code": 503\n  }\n}';
  const bareItems = await collectItems(parseSseFrames(resultByteStream([
    { ok: true, value: encoder.encode(`\n\ndata: {"ok":true}\n\n${bareJson}\n`) },
  ])));
  expect(bareItems).toEqual([
    { ok: true, value: { type: 'sse', data: '{"ok":true}' } },
    { ok: true, value: { type: 'sse-raw', data: bareJson } },
  ]);
});

test('parseSseFrames propagates transport Err untouched and does not call source.return() on early stop', async () => {
  const transportError = { kind: 'transport' as const, cause: new Error('ECONNRESET') };
  const failed = await collectItems(parseSseFrames(resultByteStream([
    { ok: true, value: encoder.encode('data: first\n\n') },
    { ok: false, error: transportError },
    { ok: true, value: encoder.encode('data: ignored\n\n') },
  ])));
  expect(failed).toEqual([
    { ok: true, value: { type: 'sse', data: 'first' } },
    { ok: false, error: transportError },
  ]);

  const hanging = hangingAfterByteStream(encoder.encode('data: one\n\ndata: two\n\n'));
  const seen = [];
  for await (const item of parseSseFrames(hanging.stream)) {
    seen.push(item);
    break;
  }
  expect(seen).toEqual([{ ok: true, value: { type: 'sse', data: 'one' } }]);
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);
});

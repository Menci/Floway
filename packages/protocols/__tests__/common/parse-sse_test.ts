import { expect, test } from 'vitest';

import { parseSseFrames, parseSSEStream } from '../../src/common/parse-sse.ts';
import type { Result } from '@floway-dev/pipeline';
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

test('parseSseFrames flushes split multi-byte UTF-8 and a trailing event without a blank line', async () => {
  const bytes = new TextEncoder().encode('event: delta\ndata: {"text":"你好😀"}');
  const split = bytes.indexOf(0xf0) + 2;
  const body = async function* (): AsyncGenerator<Result<Uint8Array, never>> {
    yield { ok: true, value: bytes.subarray(0, split) };
    yield { ok: true, value: bytes.subarray(split) };
  };

  expect(await Array.fromAsync(parseSseFrames(body()))).toEqual([
    { ok: true, value: { type: 'sse', event: 'delta', data: '{"text":"你好😀"}' } },
  ]);
});

test('parseSseFrames stops immediately on an upstream Err without flushing partial trailing bytes', async () => {
  const failure = { kind: 'transport', cause: new Error('reset') };
  const body = async function* (): AsyncGenerator<Result<Uint8Array, typeof failure>> {
    yield { ok: true, value: new TextEncoder().encode('data: {"ok":1}\n\ndata: {"partial":') };
    yield { ok: false, error: failure };
  };

  const frames = await Array.fromAsync(parseSseFrames(body()));
  expect(frames).toEqual([
    { ok: true, value: { type: 'sse', data: '{"ok":1}' } },
    { ok: false, error: failure },
  ]);
});

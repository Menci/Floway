import { Hono } from 'hono';
import { expect, test, vi } from 'vitest';

import {
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  EARLY_STREAM_GRACE_PERIOD_MS,
  serializeSseFrame,
  serveEarlySse,
  serveSse,
  type SseOutcome,
} from '../../../src/data-plane/shared/sse.ts';
import { FakeTime } from '../../test-time.ts';
import { parseSSEStream } from '@floway-dev/protocols/common';
import { sseCommentFrame, type SseFrame, type SseWritableFrame, sseFrame, sseRawFrame } from '@floway-dev/protocols/common';
import { assertEquals } from '@floway-dev/test-utils';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
};

const closedIteratorResult = (): IteratorResult<SseFrame> => ({
  done: true,
  value: undefined,
});

const createIdleSSEEvents = () => {
  let pendingNext: Deferred<IteratorResult<SseFrame>> | undefined;
  let returnCalled = false;

  const events: AsyncIterable<SseFrame> = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          pendingNext = deferred<IteratorResult<SseFrame>>();
          return pendingNext.promise;
        },
        return() {
          returnCalled = true;
          pendingNext?.resolve(closedIteratorResult());
          return Promise.resolve(closedIteratorResult());
        },
      };
    },
  };

  return {
    events,
    hasPendingNext: () => pendingNext !== undefined,
    rejectNext: (error: unknown) => pendingNext?.reject(error),
    returnCalled: () => returnCalled,
  };
};

const waitForIteratorStart = async (events: ReturnType<typeof createIdleSSEEvents>) => {
  for (let i = 0; i < 10; i++) {
    if (events.hasPendingNext()) return;
    await Promise.resolve();
  }

  throw new Error('SSE iterator did not start');
};

const waitForIteratorReturn = async (events: ReturnType<typeof createIdleSSEEvents>) => {
  for (let i = 0; i < 10; i++) {
    if (events.returnCalled()) return;
    await Promise.resolve();
  }

  throw new Error('SSE iterator was not stopped');
};

type TestOptions = Omit<Parameters<typeof serveSse<SseWritableFrame>>[1], 'events'>;

const requestSSE = async (events: AsyncIterable<SseWritableFrame>, options: Partial<TestOptions>): Promise<Response> => {
  const app = new Hono();
  app.get('/', c =>
    serveSse(c, {
      events,
      keepAlive: sseCommentFrame('keepalive'),
      downstreamAbortController: undefined,
      protocol: {
        encode: frame => ({ wire: serializeSseFrame(frame) }),
        eof: () => ({ type: 'completed' }),
        failure: () => [serializeSseFrame(sseFrame('failure'))],
      },
      settle: () => {},
      ...options,
    }));
  return await app.request('/');
};

const decodeChunk = (value: Uint8Array | undefined): string => new TextDecoder().decode(value);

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

test('SSE egress emits the keepalive frame while idle', async () => {
  const time = new FakeTime();
  const idle = createIdleSSEEvents();

  try {
    const response = await requestSSE(idle.events, {});
    const reader = response.body!.getReader();

    await waitForIteratorStart(idle);
    const read = reader.read();
    await time.tickAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);

    const chunk = await read;
    assertEquals(decodeChunk(chunk.value), ': keepalive\n\n');

    await reader.cancel();
  } finally {
    time.restore();
  }
});

test('SSE egress settles cancellation once without rendering a racing iterator error', async () => {
  const idle = createIdleSSEEvents();
  const settle = vi.fn<(outcome: SseOutcome) => void>();
  const failure = vi.fn<TestOptions['protocol']['failure']>(() => [serializeSseFrame(sseFrame('unexpected failure'))]);
  const response = await requestSSE(idle.events, {
    protocol: { encode: frame => ({ wire: serializeSseFrame(frame) }), eof: () => ({ type: 'completed' }), failure },
    settle,
  });
  const reader = response.body!.getReader();

  await waitForIteratorStart(idle);
  await reader.cancel();
  idle.rejectNext(new Error('late upstream stream failure'));
  await waitForIteratorReturn(idle);

  assertEquals(idle.returnCalled(), true);
  await vi.waitFor(() => expect(settle.mock.calls).toEqual([[{ type: 'cancelled' }]]));
  expect(failure).not.toHaveBeenCalled();
});

test('SSE egress aborts a pending upstream SSE reader when the downstream response is canceled', async () => {
  const upstreamCanceled = deferred<void>();
  let upstreamController!: ReadableStreamDefaultController<Uint8Array>;
  const downstreamAbortController = new AbortController();
  const upstreamBody = new ReadableStream<Uint8Array>({
    start(controller) {
      upstreamController = controller;
    },
    cancel() {
      upstreamCanceled.resolve();
    },
  });
  const response = await requestSSE(
    parseSSEStream(upstreamBody, {
      signal: downstreamAbortController.signal,
    }),
    {
      downstreamAbortController,
    },
  );
  const reader = response.body!.getReader();
  const pendingRead = reader.read();
  let cancelResponse: Promise<void> | undefined;

  try {
    await waitForMicrotasks();
    cancelResponse = reader.cancel();

    const cancelState = await cancelStateWithin(upstreamCanceled.promise, 20);

    assertEquals(cancelState, 'canceled');
  } finally {
    try {
      upstreamController.close();
    } catch {
      // The stream is already canceled in the passing path.
    }
    await pendingRead.catch(() => {});
    await cancelResponse?.catch(() => {});
  }
});

test('SSE egress writes a raw frame without SSE field framing', async () => {
  const data = JSON.stringify({ error: { code: 500, status: 'INTERNAL', message: 'failure' } });
  const frames = async function* () {
    yield sseFrame('{"candidates":[]}');
    yield sseRawFrame(data);
  };
  const response = await requestSSE(frames(), {});
  assertEquals(await response.text(), `data: {"candidates":[]}\n\n${data}`);
});

test('SSE serialization emits a data field for every line of a named event', () => {
  const wire = serializeSseFrame(sseFrame('first\r\nsecond\r\n\nlast', 'message'));
  expect(wire).toBe('event: message\ndata: first\ndata: second\ndata: \ndata: last\n\n');
});

test.each(['read', 'encode', 'eof'] as const)('SSE egress renders and settles a %s failure after earlier output', async failureAt => {
  const error = new Error(`failed at ${failureAt}`);
  const settle = vi.fn<(outcome: SseOutcome) => void>();
  const failure = vi.fn<TestOptions['protocol']['failure']>(() => [serializeSseFrame(sseFrame('protocol failure'))]);
  const frames = async function* () {
    yield sseFrame('partial');
    if (failureAt === 'read') throw error;
    if (failureAt === 'encode') yield sseFrame('unencodable');
  };
  const response = await requestSSE(frames(), {
    protocol: {
      encode: frame => {
        if (frame.type === 'sse' && frame.data === 'unencodable') throw error;
        return { wire: serializeSseFrame(frame) };
      },
      eof: () => ({ type: 'premature-eof', error }),
      failure,
    },
    settle,
  });
  expect(await response.text()).toBe('data: partial\n\ndata: protocol failure\n\n');
  expect(failure.mock.calls).toEqual([[error]]);
  expect(settle.mock.calls).toEqual([[{ type: failureAt === 'eof' ? 'premature-eof' : 'source-error', error }]]);
});

test('SSE egress closes the iterator at a protocol terminal without pulling another frame', async () => {
  const closed = vi.fn();
  const settle = vi.fn<(outcome: SseOutcome) => void>();
  const frames = async function* () {
    try {
      yield sseFrame('terminal');
      throw new Error('trailing read');
    } finally {
      closed();
    }
  };
  const response = await requestSSE(frames(), {
    protocol: {
      encode: frame => ({
        wire: serializeSseFrame(frame),
        end: { type: 'protocol-error', trailer: [serializeSseFrame(sseFrame('trailer'))] },
      }),
      eof: () => { throw new Error('unexpected EOF'); },
      failure: () => [serializeSseFrame(sseFrame('unexpected failure'))],
    },
    settle,
  });
  expect(await response.text()).toBe('data: terminal\n\ndata: trailer\n\n');
  expect(closed).toHaveBeenCalledOnce();
  expect(settle.mock.calls).toEqual([[{ type: 'protocol-error' }]]);
});

test('serveEarlySse delegates fast responses and fast rejections before the grace period expires', async () => {
  const time = new FakeTime();
  const resolveEarly = vi.fn();

  try {
    const app = new Hono();
    app.get('/fast-ok', c =>
      serveEarlySse<SseWritableFrame, string>(c, {
        keepAlive: sseCommentFrame('keepalive'),
        downstreamAbortController: undefined,
        open: () => Promise.resolve('upstream-fast'),
        respondBeforeCommit: source => new Response(`verbatim:${source}`, {
          status: 429,
          headers: { 'retry-after': '7' },
        }),
        resolve: resolveEarly,
        onOpenError: () => ({ frames: [], settle: () => {} }),
      }));
    app.get('/fast-throw', async c => {
      try {
        return await serveEarlySse<SseWritableFrame, string>(c, {
          keepAlive: sseCommentFrame('keepalive'),
          downstreamAbortController: undefined,
          open: () => Promise.reject(new Error('fast dial boom')),
          respondBeforeCommit: () => new Response('unreachable'),
          resolve: resolveEarly,
          onOpenError: () => ({ frames: [], settle: () => {} }),
        });
      } catch (error) {
        return c.text(`caught:${error instanceof Error ? error.message : String(error)}`, 502);
      }
    });

    const fastOk = await app.request('/fast-ok');
    expect(fastOk.status).toBe(429);
    expect(fastOk.headers.get('retry-after')).toBe('7');
    expect(fastOk.headers.get('x-accel-buffering')).toBeNull();
    expect(await fastOk.text()).toBe('verbatim:upstream-fast');
    expect(resolveEarly).not.toHaveBeenCalled();

    const fastThrow = await app.request('/fast-throw');
    expect(fastThrow.status).toBe(502);
    expect(await fastThrow.text()).toBe('caught:fast dial boom');
  } finally {
    time.restore();
  }
});

test('serveEarlySse commits HTTP 200 SSE with prelude and periodic keepalives once grace period elapses', async () => {
  const time = new FakeTime();
  const opened = deferred<AsyncIterable<SseWritableFrame>>();
  const settle = vi.fn<(outcome: SseOutcome) => void>();
  const respondBeforeCommit = vi.fn();

  try {
    const app = new Hono();
    app.get('/', c =>
      serveEarlySse<SseWritableFrame, AsyncIterable<SseWritableFrame>>(c, {
        keepAlive: sseCommentFrame('keepalive'),
        downstreamAbortController: undefined,
        open: () => opened.promise,
        respondBeforeCommit,
        resolve: events => ({
          type: 'stream',
          events,
          protocol: {
            encode: frame => ({ wire: serializeSseFrame(frame) }),
            eof: () => ({ type: 'completed' }),
            failure: () => [serializeSseFrame(sseFrame('failure'))],
          },
          settle,
        }),
        onOpenError: () => ({ frames: [serializeSseFrame(sseFrame('open-error'))], settle: () => {} }),
      }));

    const responsePromise = Promise.resolve(app.request('/'));
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const response = await responsePromise;
    expect(respondBeforeCommit).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('x-accel-buffering')).toBe('no');

    const reader = response.body!.getReader();
    const first = await reader.read();
    assertEquals(decodeChunk(first.value), ': keepalive\n\n');

    const secondRead = reader.read();
    await time.tickAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
    const second = await secondRead;
    assertEquals(decodeChunk(second.value), ': keepalive\n\n');

    opened.resolve((async function* () {
      yield sseFrame('hello');
    })());

    const third = await reader.read();
    assertEquals(decodeChunk(third.value), 'data: hello\n\n');
    const done = await reader.read();
    expect(done.done).toBe(true);
    expect(settle.mock.calls).toEqual([[{ type: 'completed' }]]);
  } finally {
    time.restore();
  }
});

test('serveEarlySse renders in-band error frames when open rejects or resolves to error after grace period', async () => {
  const time = new FakeTime();
  const onOpenErrorSettle = vi.fn();
  const resolveErrorSettle = vi.fn();
  const slowThrow = deferred<string>();
  const slowError = deferred<string>();

  try {
    const app = new Hono();
    app.get('/throw', c =>
      serveEarlySse<SseWritableFrame, string>(c, {
        keepAlive: sseCommentFrame('keepalive'),
        downstreamAbortController: undefined,
        open: () => slowThrow.promise,
        respondBeforeCommit: () => new Response('unreachable'),
        resolve: () => { throw new Error('unreachable'); },
        onOpenError: error => ({
          frames: [serializeSseFrame(sseFrame(`err:${error instanceof Error ? error.message : String(error)}`))],
          settle: onOpenErrorSettle,
        }),
      }));
    app.get('/resolve-error', c =>
      serveEarlySse<SseWritableFrame, string>(c, {
        keepAlive: sseFrame(JSON.stringify({ type: 'ping' }), 'ping'),
        downstreamAbortController: undefined,
        open: () => slowError.promise,
        respondBeforeCommit: () => new Response('unreachable'),
        resolve: source => ({
          type: 'error',
          frames: [serializeSseFrame(sseFrame(JSON.stringify({ type: 'error', source }), 'error'))],
          settle: resolveErrorSettle,
        }),
        onOpenError: () => ({ frames: [], settle: () => {} }),
      }));

    const thrownPromise = Promise.resolve(app.request('/throw'));
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const thrown = await thrownPromise;
    expect(thrown.status).toBe(200);
    slowThrow.reject(new Error('dial boom'));
    expect(await thrown.text()).toBe(': keepalive\n\ndata: err:dial boom\n\n');
    expect(onOpenErrorSettle).toHaveBeenCalledOnce();

    const resolvedErrorPromise = Promise.resolve(app.request('/resolve-error'));
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const resolvedError = await resolvedErrorPromise;
    expect(resolvedError.status).toBe(200);
    slowError.resolve('upstream-500');
    expect(await resolvedError.text()).toBe(
      'event: ping\ndata: {"type":"ping"}\n\nevent: error\ndata: {"type":"error","source":"upstream-500"}\n\n',
    );
    expect(resolveErrorSettle).toHaveBeenCalledOnce();
  } finally {
    time.restore();
  }
});

test('serveEarlySse aborts upstream and cleans up late sources when cancelled during grace or after commit', async () => {
  const time = new FakeTime();
  try {
    // 1. Cancelled during grace period before HTTP 200 SSE is committed.
    const graceOpened = deferred<{ id: string }>();
    const graceController = new AbortController();
    const requestAbort = new AbortController();
    const graceOnCancelledDuringOpen = vi.fn();
    const graceOnCancelledBeforeOpen = vi.fn();
    const graceRespondBeforeCommit = vi.fn();

    const graceApp = new Hono();
    graceApp.get('/', c =>
      serveEarlySse<SseWritableFrame, { id: string }>(c, {
        keepAlive: sseCommentFrame('keepalive'),
        downstreamAbortController: graceController,
        open: () => graceOpened.promise,
        respondBeforeCommit: graceRespondBeforeCommit,
        resolve: () => { throw new Error('unreachable'); },
        onOpenError: () => ({ frames: [], settle: () => {} }),
        onCancelledDuringOpen: graceOnCancelledDuringOpen,
        onCancelledBeforeOpen: graceOnCancelledBeforeOpen,
      }));

    const gracePromise = Promise.resolve(graceApp.request(new Request('http://localhost/', { signal: requestAbort.signal })));
    await waitForMicrotasks();
    requestAbort.abort();
    const graceResponse = await gracePromise;
    expect(graceResponse.status).toBe(499);
    expect(graceController.signal.aborted).toBe(true);
    expect(graceOnCancelledDuringOpen).toHaveBeenCalledOnce();
    expect(graceRespondBeforeCommit).not.toHaveBeenCalled();

    graceOpened.resolve({ id: 'late-grace' });
    await waitForMicrotasks();
    expect(graceOnCancelledBeforeOpen).toHaveBeenCalledWith({ id: 'late-grace' });

    // 2. Cancelled after grace period elapsed and HTTP 200 SSE committed.
    const committedOpened = deferred<{ id: string }>();
    const committedController = new AbortController();
    const committedOnCancelledDuringOpen = vi.fn();
    const committedOnCancelledBeforeOpen = vi.fn();

    const committedApp = new Hono();
    committedApp.get('/', c =>
      serveEarlySse<SseWritableFrame, { id: string }>(c, {
        keepAlive: sseCommentFrame('keepalive'),
        downstreamAbortController: committedController,
        open: () => committedOpened.promise,
        respondBeforeCommit: () => new Response('unreachable'),
        resolve: () => { throw new Error('unreachable'); },
        onOpenError: () => ({ frames: [], settle: () => {} }),
        onCancelledDuringOpen: committedOnCancelledDuringOpen,
        onCancelledBeforeOpen: committedOnCancelledBeforeOpen,
      }));

    const committedPromise = Promise.resolve(committedApp.request('/'));
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const committedResponse = await committedPromise;
    const reader = committedResponse.body!.getReader();
    const prelude = await reader.read();
    assertEquals(decodeChunk(prelude.value), ': keepalive\n\n');

    await reader.cancel();
    await waitForMicrotasks();
    expect(committedController.signal.aborted).toBe(true);
    expect(committedOnCancelledDuringOpen).toHaveBeenCalledOnce();

    committedOpened.resolve({ id: 'late-upstream' });
    await waitForMicrotasks();
    expect(committedOnCancelledBeforeOpen).toHaveBeenCalledWith({ id: 'late-upstream' });
  } finally {
    time.restore();
  }
});

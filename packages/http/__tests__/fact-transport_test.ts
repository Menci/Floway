import { describe, expect, it, vi } from 'vitest';

import {
  appendHeader,
  getHeader,
  sendHttpRequest,
} from '../src/index.ts';
import type {
  Fetcher,
  HttpHeaders,
  HttpResponseFact,
  HttpStreamError,
  HttpTransportResult,
} from '../src/index.ts';
import {
  asEntry,
  createHostScope,
  defineFacts,
  required,
  secret,
} from '@floway-dev/pipeline';
import type { ManagedStream } from '@floway-dev/pipeline';

interface TransportRequestFacts {
  'http.url': string;
  'http.method': string;
  'http.headers': HttpHeaders;
  'http.body': Uint8Array | null;
}

interface TransportResponseFacts {
  httpResult: HttpTransportResult;
}

interface TransportServices {
  fetcher: Fetcher;
}

const transportSpace = defineFacts<TransportRequestFacts, TransportResponseFacts, TransportServices>({
  handles: {
    response: {
      httpResult: { value: { body: true } },
    },
  },
});

const httpTerminalStage = transportSpace.defineStage({
  name: 'http-terminal',
  request: {
    needs: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
    },
  },
  return: {
    provides: {
      httpResult: required<HttpTransportResult>(),
    },
  },
  execute: async (facts, scope) => ({
    httpResult: await sendHttpRequest(
      {
        url: facts['http.url'],
        method: facts['http.method'],
        headers: facts['http.headers'],
        body: facts['http.body'],
      },
      scope,
      scope.services.fetcher,
    ),
  }),
});

const httpEntry = asEntry(transportSpace.compose('http-transport-test', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
  },
  exit: {
    httpResult: required<HttpTransportResult>(),
  },
  stages: [],
  ending: httpTerminalStage,
}));

const makeHost = () => {
  const controller = new AbortController();
  const background: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const host = createHostScope({
    signal: controller.signal,
    waitUntil: work => {
      background.push(work.catch(error => {
        errors.push(error);
      }));
    },
  });
  const settle = async (): Promise<void> => {
    for (;;) {
      const snapshot = [...background];
      await Promise.all(snapshot);
      if (background.length === snapshot.length) break;
    }
  };
  return { host, controller, errors, settle };
};

const readAll = async (
  host: ReturnType<typeof createHostScope>,
  stream: ManagedStream<Uint8Array, HttpStreamError>,
): Promise<{ chunks: Uint8Array[]; error: HttpStreamError | undefined }> => {
  const chunks: Uint8Array[] = [];
  let error: HttpStreamError | undefined;
  for await (const frame of host.read(stream)) {
    if (!frame.ok) error = frame.error;
    else chunks.push(frame.value);
  }
  return { chunks, error };
};

const decodeChunks = (chunks: readonly Uint8Array[]): string => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
};

describe('sendHttpRequest', () => {
  it('unwraps Secret headers into tuple lines preserving multiplicity, sends subarray bytes, and streams response chunks', async () => {
    let observedUrl: string | undefined;
    let observedMethod: string | undefined;
    let observedHeaders: HeadersInit | undefined;
    let observedBodyText: string | undefined;
    let observedSignal: AbortSignal | null | undefined;

    const backing = new TextEncoder().encode('xxhello-worldyy');
    const subarrayBody = backing.subarray(2, 13);

    const fetcher: Fetcher = async (url, init) => {
      observedUrl = url;
      observedMethod = init.method;
      observedHeaders = init.headers;
      observedBodyText = await new Response(init.body).text();
      observedSignal = init.signal;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(0));
          controller.enqueue(new TextEncoder().encode('chunk-1 '));
          controller.enqueue(new Uint8Array(0));
          controller.enqueue(new TextEncoder().encode('chunk-2'));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 201,
        headers: [
          ['x-response', 'ok'],
          ['set-cookie', 'a=1'],
          ['set-cookie', 'b=2'],
        ],
      });
    };

    const { host, errors, settle } = makeHost();
    const requestHeaders = appendHeader(
      [
        ['Authorization', secret('top-secret').map(token => `Bearer ${token}`)],
        ['X-Tag', 'one'],
      ],
      'X-Tag',
      'two',
    );

    const before = performance.now();
    const call = host.run(httpEntry, {
      'http.url': 'https://api.example.com/v1/chat',
      'http.method': 'POST',
      'http.headers': requestHeaders,
      'http.body': subarrayBody,
    }, { services: { fetcher } });
    const { httpResult } = await call;
    const after = performance.now();

    expect(observedUrl).toBe('https://api.example.com/v1/chat');
    expect(observedMethod).toBe('POST');
    expect(observedHeaders).toEqual([
      ['Authorization', 'Bearer top-secret'],
      ['X-Tag', 'one'],
      ['X-Tag', 'two'],
    ]);
    expect(observedBodyText).toBe('hello-world');
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);

    expect(httpResult.ok).toBe(true);
    if (!httpResult.ok) throw new Error('expected ok');
    expect(httpResult.value.status).toBe(201);
    expect(getHeader(httpResult.value.headers, 'x-response')).toBe('ok');
    expect(httpResult.value.startedAt).toBeGreaterThanOrEqual(before);
    expect(httpResult.value.startedAt).toBeLessThanOrEqual(after);
    if (httpResult.value.body === null) throw new Error('expected response body stream');

    const { chunks, error } = await readAll(host, httpResult.value.body);
    expect(error).toBeUndefined();
    expect(chunks).toHaveLength(2);
    expect(decodeChunks(chunks)).toBe('chunk-1 chunk-2');

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('returns null body when Response.body is null', async () => {
    const fetcher: Fetcher = async (_url, init) => {
      expect(init.body).toBeNull();
      return new Response(null, { status: 204, headers: { 'x-empty': 'yes' } });
    };

    const { host, errors, settle } = makeHost();
    const call = host.run(httpEntry, {
      'http.url': 'https://api.example.com/v1/ping',
      'http.method': 'GET',
      'http.headers': [],
      'http.body': null,
    }, { services: { fetcher } });

    const { httpResult } = await call;
    expect(httpResult.ok).toBe(true);
    if (!httpResult.ok) throw new Error('expected ok');
    expect(httpResult.value.status).toBe(204);
    expect(httpResult.value.body).toBeNull();
    expect(getHeader(httpResult.value.headers, 'x-empty')).toBe('yes');

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('maps any thrown error from fetcher to transport Err without allowlisting exception classes', async () => {
    class ProxyDialError extends Error {
      override readonly name = 'ProxyDialError';
    }

    const cases: readonly { label: string; thrown: unknown; expectedMessage: string }[] = [
      { label: 'Error', thrown: new Error('socket closed'), expectedMessage: 'socket closed' },
      { label: 'TypeError', thrown: new TypeError('fetch failed'), expectedMessage: 'fetch failed' },
      { label: 'ProxyDialError', thrown: new ProxyDialError('connect ECONNREFUSED'), expectedMessage: 'connect ECONNREFUSED' },
      { label: 'AggregateError', thrown: new AggregateError([new Error('a')], 'all dials failed'), expectedMessage: 'all dials failed' },
      { label: 'DOMException', thrown: new DOMException('timed out', 'TimeoutError'), expectedMessage: 'timed out' },
      { label: 'string', thrown: 'raw failure', expectedMessage: 'raw failure' },
    ];

    for (const { label, thrown, expectedMessage } of cases) {
      const fetcher: Fetcher = async () => {
        throw thrown;
      };
      const { host, errors, settle } = makeHost();
      const call = host.run(httpEntry, {
        'http.url': 'https://api.example.com/v1/fail',
        'http.method': 'POST',
        'http.headers': [],
        'http.body': null,
      }, { services: { fetcher } });

      const { httpResult } = await call;
      expect(httpResult.ok, label).toBe(false);
      if (httpResult.ok) throw new Error('expected Err');
      expect(httpResult.error.kind, label).toBe('transport');
      expect(httpResult.error.cause, label).toBe(thrown);
      expect(httpResult.error.message, label).toBe(expectedMessage);

      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }
  });

  it('safely formats Object.create(null) and uncoercible throws from fetcher, body reads, and abort reasons without throwing TypeError', async () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.detail = 'null-prototype rejection';
    const hostilePrimitive = {
      [Symbol.toPrimitive]() {
        throw new Error('cannot coerce');
      },
    };

    // 1. Pre-header fetcher throws Object.create(null) and hostile toPrimitive object.
    for (const thrown of [nullProto, hostilePrimitive] as const) {
      const { host, errors, settle } = makeHost();
      const call = host.run(httpEntry, {
        'http.url': 'https://api.example.com/v1/null-proto-fetch',
        'http.method': 'POST',
        'http.headers': [],
        'http.body': null,
      }, {
        services: {
          fetcher: async () => {
            throw thrown;
          },
        },
      });

      const { httpResult } = await call;
      expect(httpResult.ok).toBe(false);
      if (httpResult.ok) throw new Error('expected Err');
      expect(httpResult.error.kind).toBe('transport');
      expect(httpResult.error.cause).toBe(thrown);
      expect(httpResult.error.message).toBe('[object Object]');

      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // 2. Mid-stream body read rejects with Object.create(null).
    {
      const midStreamNullProto = Object.create(null) as Record<string, unknown>;
      const underlying = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(midStreamNullProto);
        },
      });
      const { host, errors, settle } = makeHost();
      const call = host.run(httpEntry, {
        'http.url': 'https://api.example.com/v1/null-proto-stream',
        'http.method': 'GET',
        'http.headers': [],
        'http.body': null,
      }, {
        services: { fetcher: async () => new Response(underlying, { status: 200 }) },
      });

      const { httpResult } = await call;
      expect(httpResult.ok).toBe(true);
      if (!httpResult.ok || httpResult.value.body === null) throw new Error('expected body stream');

      const { chunks, error } = await readAll(host, httpResult.value.body);
      expect(chunks).toEqual([]);
      expect(error).toEqual({
        kind: 'transport',
        cause: midStreamNullProto,
        message: '[object Object]',
      });

      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // 3. Pre-aborted signal carrying Object.create(null) reason.
    {
      const abortNullProto = Object.create(null) as Record<string, unknown>;
      const fetcher = vi.fn<Fetcher>(async () => new Response('unreachable'));
      const { host, controller, errors, settle } = makeHost();
      controller.abort(abortNullProto);

      const call = host.run(httpEntry, {
        'http.url': 'https://api.example.com/v1/null-proto-abort',
        'http.method': 'GET',
        'http.headers': [],
        'http.body': null,
      }, { services: { fetcher } });

      const { httpResult } = await call;
      expect(fetcher).not.toHaveBeenCalled();
      expect(httpResult.ok).toBe(false);
      if (httpResult.ok) throw new Error('expected Err');
      expect(httpResult.error).toEqual({
        kind: 'transport',
        cause: abortNullProto,
        message: '[object Object]',
      });

      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }
  });

  it('handles pre-header abort before dispatch without calling fetcher', async () => {
    const fetcher = vi.fn<Fetcher>(async () => new Response('should not run'));
    const { host, controller, errors, settle } = makeHost();
    const reason = new Error('already cancelled');
    controller.abort(reason);

    const call = host.run(httpEntry, {
      'http.url': 'https://api.example.com/v1/pre-aborted',
      'http.method': 'GET',
      'http.headers': [],
      'http.body': null,
    }, { services: { fetcher } });

    const { httpResult } = await call;
    expect(fetcher).not.toHaveBeenCalled();
    expect(host.signal.aborted).toBe(true);
    expect(httpResult.ok).toBe(false);
    if (httpResult.ok) throw new Error('expected Err');
    expect(httpResult.error.kind).toBe('transport');
    expect(httpResult.error.cause).toBe(reason);
    expect(httpResult.error.message).toBe('already cancelled');

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('handles pre-header abort while fetcher is in-flight', async () => {
    const fetcherStarted = Promise.withResolvers<void>();
    const fetcher: Fetcher = (_url, init) => new Promise((_resolve, reject) => {
      fetcherStarted.resolve();
      init.signal?.addEventListener('abort', () => {
        reject(init.signal?.reason);
      }, { once: true });
    });

    const { host, controller, errors, settle } = makeHost();
    const call = host.run(httpEntry, {
      'http.url': 'https://api.example.com/v1/inflight',
      'http.method': 'POST',
      'http.headers': [],
      'http.body': null,
    }, { services: { fetcher } });

    await fetcherStarted.promise;
    const abortReason = new Error('client disconnected');
    controller.abort(abortReason);

    const { httpResult } = await call;
    expect(host.signal.aborted).toBe(true);
    expect(httpResult.ok).toBe(false);
    if (httpResult.ok) throw new Error('expected Err');
    expect(httpResult.error.kind).toBe('transport');
    expect(httpResult.error.cause).toBe(abortReason);
    expect(httpResult.error.message).toBe('client disconnected');

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('promptly cancels the ReadableStream reader and emits transport Err on mid-stream abort', async () => {
    const pullBlocked = Promise.withResolvers<void>();
    const cancelSpy = vi.fn();
    let reads = 0;

    const underlying = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(new TextEncoder().encode('first'));
          return;
        }
        pullBlocked.resolve();
        return new Promise<void>(() => {});
      },
      cancel(reason) {
        cancelSpy(reason);
      },
    });

    const fetcher: Fetcher = async () => new Response(underlying, { status: 200 });
    const { host, controller, errors, settle } = makeHost();

    const call = host.run(httpEntry, {
      'http.url': 'https://api.example.com/v1/stream',
      'http.method': 'POST',
      'http.headers': [],
      'http.body': null,
    }, { services: { fetcher } });

    const { httpResult } = await call;
    expect(httpResult.ok).toBe(true);
    if (!httpResult.ok) throw new Error('expected ok');
    if (httpResult.value.body === null) throw new Error('expected response body stream');

    const cursor = host.read(httpResult.value.body);
    const first = await cursor.next();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ ok: true, value: new TextEncoder().encode('first') });

    const pendingRead = cursor.next();
    await pullBlocked.promise;

    const abortReason = new Error('mid-stream cancel');
    controller.abort(abortReason);

    const second = await pendingRead;
    expect(host.signal.aborted).toBe(true);
    expect(second.done).toBe(false);
    expect(second.value).toEqual({
      ok: false,
      error: {
        kind: 'transport',
        cause: abortReason,
        message: 'mid-stream cancel',
      },
    });

    const end = await cursor.next();
    expect(end.done).toBe(true);
    expect(cancelSpy).toHaveBeenCalledWith(abortReason);
    expect(underlying.locked).toBe(false);

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('cancels the reader immediately when aborted while paused between chunks', async () => {
    const cancelSpy = vi.fn();
    let count = 0;
    const underlying = new ReadableStream<Uint8Array>({
      pull(controller) {
        count += 1;
        controller.enqueue(new TextEncoder().encode(`chunk-${count}`));
      },
      cancel(reason) {
        cancelSpy(reason);
      },
    });

    const fetcher: Fetcher = async () => new Response(underlying, { status: 200 });
    const { host, controller, errors, settle } = makeHost();

    const call = host.run(httpEntry, {
      'http.url': 'https://api.example.com/v1/paused',
      'http.method': 'GET',
      'http.headers': [],
      'http.body': null,
    }, { services: { fetcher } });

    const { httpResult } = await call;
    expect(httpResult.ok).toBe(true);
    if (!httpResult.ok) throw new Error('expected ok');
    if (httpResult.value.body === null) throw new Error('expected response body stream');
    const cursor = host.read(httpResult.value.body);

    const first = await cursor.next();
    expect(first.done).toBe(false);
    expect(first.value?.ok).toBe(true);

    const reason = new Error('paused abort');
    controller.abort(reason);
    expect(cancelSpy).toHaveBeenCalledWith(reason);

    const next = await cursor.next();
    expect(next.done).toBe(false);
    expect(next.value).toEqual({
      ok: false,
      error: {
        kind: 'transport',
        cause: reason,
        message: 'paused abort',
      },
    });

    expect((await cursor.next()).done).toBe(true);
    expect(underlying.locked).toBe(false);

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('maps mid-stream body read throws to terminal transport Err without panicking', async () => {
    class BrokenSocketError extends Error {
      override readonly name = 'BrokenSocketError';
    }
    const readFailure = new BrokenSocketError('ECONNRESET mid-body');
    let reads = 0;

    const underlying = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(new TextEncoder().encode('partial'));
          return;
        }
        controller.error(readFailure);
      },
    });

    const fetcher: Fetcher = async () => new Response(underlying, { status: 200 });
    const { host, errors, settle } = makeHost();

    const call = host.run(httpEntry, {
      'http.url': 'https://api.example.com/v1/reset',
      'http.method': 'GET',
      'http.headers': [],
      'http.body': null,
    }, { services: { fetcher } });

    const { httpResult } = await call;
    expect(httpResult.ok).toBe(true);
    if (!httpResult.ok) throw new Error('expected ok');
    if (httpResult.value.body === null) throw new Error('expected response body stream');

    const { chunks, error } = await readAll(host, httpResult.value.body);
    expect(decodeChunks(chunks)).toBe('partial');
    expect(error).toEqual({
      kind: 'transport',
      cause: readFailure,
      message: 'ECONNRESET mid-body',
    });
    expect(underlying.locked).toBe(false);

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('removes the exact abort listener registered on producer.signal on both normal EOF and read error', async () => {
    for (const mode of ['eof', 'read-error'] as const) {
      let addSpy: ReturnType<typeof vi.spyOn> | undefined;
      let removeSpy: ReturnType<typeof vi.spyOn> | undefined;

      const spyEntry = asEntry(transportSpace.compose(`listener-cleanup-${mode}`, {
        entry: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
        },
        exit: {
          httpResult: required<HttpTransportResult>(),
        },
        stages: [],
        ending: transportSpace.defineStage({
          name: 'spied-terminal',
          request: {
            needs: {
              'http.url': required<string>(),
              'http.method': required<string>(),
              'http.headers': required<HttpHeaders>(),
              'http.body': required<Uint8Array | null>(),
            },
          },
          return: {
            provides: { httpResult: required<HttpTransportResult>() },
          },
          execute: async (facts, scope) => {
            addSpy = vi.spyOn(scope.signal, 'addEventListener');
            removeSpy = vi.spyOn(scope.signal, 'removeEventListener');
            return {
              httpResult: await sendHttpRequest(
                {
                  url: facts['http.url'],
                  method: facts['http.method'],
                  headers: facts['http.headers'],
                  body: facts['http.body'],
                },
                scope,
                scope.services.fetcher,
              ),
            };
          },
        }),
      }));

      let reads = 0;
      const underlying = new ReadableStream<Uint8Array>({
        pull(controller) {
          reads += 1;
          if (reads === 1) {
            controller.enqueue(new TextEncoder().encode('ok'));
            return;
          }
          if (mode === 'eof') controller.close();
          else controller.error(new Error('read boom'));
        },
      });

      const { host, errors, settle } = makeHost();
      const call = host.run(spyEntry, {
        'http.url': `https://api.example.com/v1/${mode}`,
        'http.method': 'GET',
        'http.headers': [],
        'http.body': null,
      }, {
        services: { fetcher: async () => new Response(underlying, { status: 200 }) },
      });

      const { httpResult } = await call;
      expect(httpResult.ok, mode).toBe(true);
      if (!httpResult.ok) throw new Error('expected ok');
      if (httpResult.value.body === null) throw new Error('expected response body stream');

      expect(addSpy, mode).toHaveBeenCalledTimes(1);
      const [eventName, listener] = addSpy!.mock.calls[0]!;
      expect(eventName, mode).toBe('abort');
      expect(typeof listener, mode).toBe('function');
      expect(removeSpy, mode).not.toHaveBeenCalled();

      const outcome = await readAll(host, httpResult.value.body);
      if (mode === 'eof') {
        expect(outcome.error).toBeUndefined();
      } else {
        expect(outcome.error?.message).toBe('read boom');
      }
      expect(removeSpy, mode).toHaveBeenCalledWith('abort', listener);

      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }
  });

  it('does not panic or overwrite Err when underlying reader.cancel rejects during abort unwind', async () => {
    const pullBlocked = Promise.withResolvers<void>();
    const underlying = new ReadableStream<Uint8Array>({
      pull() {
        pullBlocked.resolve();
        return new Promise<void>(() => {});
      },
      cancel() {
        return Promise.reject(new Error('cancel cleanup failed'));
      },
    });

    const fetcher: Fetcher = async () => new Response(underlying, { status: 200 });
    const { host, controller, errors, settle } = makeHost();

    const call = host.run(httpEntry, {
      'http.url': 'https://api.example.com/v1/cancel-throws',
      'http.method': 'GET',
      'http.headers': [],
      'http.body': null,
    }, { services: { fetcher } });

    const { httpResult } = await call;
    expect(httpResult.ok).toBe(true);
    if (!httpResult.ok) throw new Error('expected ok');
    if (httpResult.value.body === null) throw new Error('expected response body stream');

    const cursor = host.read(httpResult.value.body);
    const pendingRead = cursor.next();
    await pullBlocked.promise;

    const abortReason = new Error('caller abort');
    controller.abort(abortReason);

    const frame = await pendingRead;
    expect(frame.done).toBe(false);
    expect(frame.value).toEqual({
      ok: false,
      error: {
        kind: 'transport',
        cause: abortReason,
        message: 'caller abort',
      },
    });
    expect((await cursor.next()).done).toBe(true);
    expect(underlying.locked).toBe(false);

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('drains and releases the ReadableStream reader on early cursor.discard() and abort(call).discard()', async () => {
    // 1. Early cursor.discard() on a finite stream drains remaining chunks and releases lock.
    {
      let pulled = 0;
      const underlying = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          if (pulled <= 3) controller.enqueue(new TextEncoder().encode(`p${pulled}`));
          else controller.close();
        },
      });
      const fetcher: Fetcher = async () => new Response(underlying, { status: 200 });
      const { host, errors, settle } = makeHost();

      const call = host.run(httpEntry, {
        'http.url': 'https://api.example.com/v1/discard-finite',
        'http.method': 'GET',
        'http.headers': [],
        'http.body': null,
      }, { services: { fetcher } });

      const { httpResult } = await call;
      expect(httpResult.ok).toBe(true);
      if (!httpResult.ok) throw new Error('expected ok');
      if (httpResult.value.body === null) throw new Error('expected response body stream');

      const cursor = host.read(httpResult.value.body);
      const first = await cursor.next();
      expect(first.done).toBe(false);
      cursor.discard();

      host.discard(call);
      host.close();
      await settle();

      expect(underlying.locked).toBe(false);
      expect(errors).toEqual([]);
    }

    // 2. Early abort(call).discard() on a never-closing stream cancels the reader and settles cleanly.
    {
      const cancelSpy = vi.fn();
      let pulled = 0;
      const underlying = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          if (pulled === 1) {
            controller.enqueue(new TextEncoder().encode('done-marker'));
            return;
          }
          return new Promise<void>(() => {});
        },
        cancel(reason) {
          cancelSpy(reason);
        },
      });
      const fetcher: Fetcher = async () => new Response(underlying, { status: 200 });
      const { host, errors, settle } = makeHost();

      const call = host.run(httpEntry, {
        'http.url': 'https://api.example.com/v1/discard-open',
        'http.method': 'GET',
        'http.headers': [],
        'http.body': null,
      }, { services: { fetcher } });

      const { httpResult } = await call;
      expect(httpResult.ok).toBe(true);
      if (!httpResult.ok) throw new Error('expected ok');
      if (httpResult.value.body === null) throw new Error('expected response body stream');

      const cursor = host.read(httpResult.value.body);
      await cursor.next();
      cursor.discard();

      const teardownReason = new Error('host done');
      host.abort(call, teardownReason).discard();
      host.close();
      await settle();

      expect(cancelSpy).toHaveBeenCalledWith(teardownReason);
      expect(underlying.locked).toBe(false);
      expect(errors).toEqual([]);
    }
  });

  it('accepts through-stage scopes with custom services directly', async () => {
    const customSpace = defineFacts<
      TransportRequestFacts,
      { http: HttpResponseFact | null },
      { fetcher: Fetcher; tag: string }
    >({
      handles: { response: { http: { body: true } } },
    });

    const throughStage = customSpace.defineStage({
      name: 'custom-through',
      through: {
        request: {
          needs: {
            'http.url': required<string>(),
            'http.method': required<string>(),
            'http.headers': required<HttpHeaders>(),
            'http.body': required<Uint8Array | null>(),
          },
        },
        response: {
          needs: { http: required<HttpResponseFact | null>() },
          provides: { http: required<HttpResponseFact | null>() },
        },
      },
      execute: async (facts, scope) => {
        const res = await sendHttpRequest(
          {
            url: facts['http.url'],
            method: facts['http.method'],
            headers: facts['http.headers'],
            body: facts['http.body'],
          },
          scope,
          scope.services.fetcher,
        );
        const child = await scope.next(facts);
        return { ...child, http: res.ok ? res.value : null };
      },
    });

    const entry = asEntry(customSpace.compose('custom-services-compat', {
      entry: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      exit: { http: required<HttpResponseFact | null>() },
      stages: [throughStage],
      ending: customSpace.defineStage({
        name: 'noop-ending',
        return: { provides: { http: required<HttpResponseFact | null>() } },
        execute: async () => ({ http: null }),
      }),
    }));

    const { host, errors, settle } = makeHost();
    const call = host.run(entry, {
      'http.url': 'https://api.example.com/v1/compat',
      'http.method': 'GET',
      'http.headers': [],
      'http.body': null,
    }, {
      services: {
        fetcher: async () => new Response(null, { status: 204 }),
        tag: 'ok',
      },
    });

    const result = await call;
    expect(result.http?.status).toBe(204);
    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });
});

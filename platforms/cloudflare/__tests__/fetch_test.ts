import { afterEach, expect, test, vi } from 'vitest';

import { cloudflareFetch } from '../src/fetch.ts';
import { HttpBodySourceError } from '@floway-dev/http';

afterEach(() => vi.unstubAllGlobals());

test('forwards method, headers, Uint8Array body, and signal to fetch', async () => {
  let observedUrl: string | URL | Request | undefined;
  let observedInit: RequestInit | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    observedUrl = url;
    observedInit = init;
    return new Response('ok', { status: 201 });
  }));

  const controller = new AbortController();
  const body = new TextEncoder().encode('payload');
  const headers = { 'content-type': 'application/json', 'x-trace': 'cf' };

  const response = await cloudflareFetch('https://example.com/v1/test', {
    method: 'POST',
    headers,
    body,
    signal: controller.signal,
  });

  expect(response.status).toBe(201);
  expect(await response.text()).toBe('ok');
  expect(observedUrl).toBe('https://example.com/v1/test');
  expect(observedInit?.method).toBe('POST');
  expect(observedInit?.headers).toEqual(headers);
  expect(observedInit?.body).toBe(body);
  expect(observedInit?.signal).toBe(controller.signal);
  expect((observedInit as RequestInit & { duplex?: string }).duplex).toBeUndefined();
});

test('omits an explicit undefined signal before delegating to fetch', async () => {
  let observedInit: RequestInit | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    observedInit = init;
    return new Response('ok');
  }));

  await cloudflareFetch('https://example.com/v1/ping', {
    method: 'GET',
    signal: undefined,
  });

  expect(observedInit?.method).toBe('GET');
  expect(observedInit && 'signal' in observedInit).toBe(false);
});

test('preserves ordered [string, string][] header entries verbatim', async () => {
  let observedInit: RequestInit | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    observedInit = init;
    return new Response('ok');
  }));

  const headers: [string, string][] = [
    ['x-custom', 'first'],
    ['x-custom', 'second'],
    ['content-type', 'application/json'],
  ];

  await cloudflareFetch('https://example.com/v1/headers', {
    method: 'POST',
    headers,
  });

  expect(observedInit?.headers).toBe(headers);
});

test('pipes a replayable body through Workers fixed-length framing', async () => {
  let observedContentLength: number | undefined;
  let observedPayload: string | undefined;
  let observed: RequestInit | undefined;
  vi.stubGlobal('FixedLengthStream', class extends TransformStream<ArrayBufferView, Uint8Array> {
    constructor(contentLength: number) {
      super();
      observedContentLength = contentLength;
    }
  });
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    observed = init;
    observedPayload = await new Response(init?.body).text();
    return new Response('ok');
  }));

  await cloudflareFetch('https://example.com', {
    method: 'POST',
    body: { contentLength: 7, open: () => new Blob(['payload']).stream() },
  });

  expect(observedContentLength).toBe(7);
  expect(observedPayload).toBe('payload');
  expect((observed as RequestInit & { duplex?: string }).duplex).toBeUndefined();
});

test('returns an early response when the upstream stops consuming the upload', async () => {
  const stopped = new Error('upstream stopped reading');
  const cancel = vi.fn();
  vi.stubGlobal('FixedLengthStream', class extends TransformStream<ArrayBufferView, Uint8Array> {
    constructor(_contentLength: number) {
      super();
    }
  });
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    const reader = (init!.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.cancel(stopped);
    return new Response('too large', { status: 413 });
  }));

  const response = await cloudflareFetch('https://example.com', {
    method: 'POST',
    body: {
      contentLength: 2,
      open: () => new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
          controller.enqueue(new Uint8Array([2]));
        },
        cancel,
      }),
    },
  });

  expect(response.status).toBe(413);
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(stopped));
});

test('rejects a replayable body with invalid content length', async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);

  await expect(cloudflareFetch('https://example.com', {
    method: 'POST',
    body: { contentLength: -1, open: () => new ReadableStream<Uint8Array>() },
  })).rejects.toThrow(RangeError);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test('rethrows HttpBodySourceError when FixedLengthStream transfer fails and workerd fetch strips the error', async () => {
  const bodySourceError = new HttpBodySourceError('spilled blob missing');
  vi.stubGlobal('FixedLengthStream', class extends TransformStream<ArrayBufferView, Uint8Array> {
    constructor(_contentLength: number) {
      super();
    }
  });
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    try {
      await new Response(init?.body).text();
    } catch {
      // Simulate workerd stripping custom subclasses/symbols/cause across kj::Exception.
      throw new Error('Network connection lost');
    }
    return new Response('unreachable');
  }));

  const thrown = await cloudflareFetch('https://example.com/v1/responses', {
    method: 'POST',
    body: {
      contentLength: 10,
      open: () => new ReadableStream<Uint8Array>({
        pull() {
          throw bodySourceError;
        },
      }),
    },
  }).catch((e: unknown) => e);

  expect(thrown).toBe(bodySourceError);
});

import { afterEach, expect, test, vi } from 'vitest';

import { nodeFetch } from '../src/fetch.ts';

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
  const headers = { 'content-type': 'application/json', 'x-trace': 'abc' };

  const response = await nodeFetch('https://example.com/v1/test', {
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
});

test('omits an explicit undefined signal before delegating to fetch', async () => {
  let observedInit: RequestInit | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    observedInit = init;
    return new Response('ok');
  }));

  await nodeFetch('https://example.com/v1/ping', {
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

  await nodeFetch('https://example.com/v1/headers', {
    method: 'POST',
    headers,
  });

  expect(observedInit?.headers).toBe(headers);
});

test('opens a replayable body with fixed framing and Node duplex', async () => {
  let observed: RequestInit | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    observed = init;
    return new Response('ok');
  }));

  await nodeFetch('https://example.com', {
    method: 'POST',
    body: { contentLength: 7, open: () => new Blob(['payload']).stream() },
  });

  expect(observed?.headers instanceof Headers && observed.headers.get('content-length')).toBe('7');
  expect((observed as RequestInit & { duplex?: string }).duplex).toBe('half');
  expect(await new Response(observed?.body).text()).toBe('payload');
});

test('rejects a replayable body with invalid content length', async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);

  await expect(nodeFetch('https://example.com', {
    method: 'POST',
    body: { contentLength: Number.NaN, open: () => new ReadableStream<Uint8Array>() },
  })).rejects.toThrow(RangeError);
  expect(fetchSpy).not.toHaveBeenCalled();
});

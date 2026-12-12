import { afterEach, expect, test, vi } from 'vitest';

import { directFetcher } from '../src/direct-fetcher.ts';

afterEach(() => vi.unstubAllGlobals());

test('directFetcher forwards FetchInit through fetch and strips explicit undefined signal', async () => {
  let observedMethod = '';
  let observedBody = '';
  let observedHeader = '';

  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request && init === undefined ? input : new Request(input, init);
    observedMethod = request.method;
    observedBody = await request.text();
    observedHeader = request.headers.get('x-test') ?? '';
    return new Response('ok', { status: 200 });
  }));

  const response = await directFetcher('https://example.test/v1/ping', {
    method: 'POST',
    headers: [['x-test', 'floway']],
    body: new TextEncoder().encode('hello'),
    signal: undefined,
  });

  expect(response.status).toBe(200);
  expect(observedMethod).toBe('POST');
  expect(observedBody).toBe('hello');
  expect(observedHeader).toBe('floway');
});

test('directFetcher streams a ReplayableBody with content-length and half duplex across retries', async () => {
  const observed: { contentLength: string | null; duplex: string | undefined; body: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    observed.push({
      contentLength: headers.get('content-length'),
      duplex: (init as (RequestInit & { duplex?: string }) | undefined)?.duplex,
      body: await new Response(init?.body).text(),
    });
    return new Response('ok', { status: 200 });
  }));

  const body = {
    contentLength: 7,
    open: () => new Blob(['payload']).stream(),
  };

  await directFetcher('https://example.test/v1/upload', {
    method: 'POST',
    headers: [['x-test', 'floway']],
    body,
  });
  await directFetcher('https://example.test/v1/upload', {
    method: 'POST',
    headers: [['x-test', 'floway']],
    body,
  });

  expect(observed).toEqual([
    { contentLength: '7', duplex: 'half', body: 'payload' },
    { contentLength: '7', duplex: 'half', body: 'payload' },
  ]);
});

test('directFetcher rejects a ReplayableBody with invalid contentLength without calling fetch', async () => {
  const fetchSpy = vi.fn();
  const openSpy = vi.fn(() => new ReadableStream<Uint8Array>());
  vi.stubGlobal('fetch', fetchSpy);

  await expect(directFetcher('https://example.test/v1/upload', {
    method: 'POST',
    body: { contentLength: -1, open: openSpy },
  })).rejects.toThrow(RangeError);

  expect(openSpy).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

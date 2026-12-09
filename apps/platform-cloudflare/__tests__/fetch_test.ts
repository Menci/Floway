import { afterEach, expect, test, vi } from 'vitest';

import { cloudflareFetch } from '../src/fetch.ts';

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

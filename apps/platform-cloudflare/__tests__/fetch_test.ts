import { afterEach, expect, test, vi } from 'vitest';

import { cloudflareFetch } from '../src/fetch.ts';

afterEach(() => vi.unstubAllGlobals());

test('forwards FetchInit onto global fetch while stripping explicit undefined slots', async () => {
  let observedUrl: unknown;
  let observedInit: RequestInit | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    observedUrl = url;
    observedInit = init;
    return new Response('ok');
  }));

  const body = new TextEncoder().encode('payload');
  const controller = new AbortController();
  const response = await cloudflareFetch('https://example.com/v1/test', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body,
    signal: controller.signal,
  });

  expect(response.status).toBe(200);
  expect(observedUrl).toBe('https://example.com/v1/test');
  expect(observedInit?.method).toBe('POST');
  expect(observedInit?.signal).toBe(controller.signal);
  expect(await new Response(observedInit?.body).text()).toBe('payload');

  await cloudflareFetch('https://example.com/v1/get', {
    method: 'GET',
    body: undefined,
    signal: undefined,
  });

  expect(observedInit).toBeDefined();
  expect('body' in observedInit!).toBe(false);
  expect('signal' in observedInit!).toBe(false);
});

import { afterEach, expect, test, vi } from 'vitest';

import { cloudflareFetch } from '../src/fetch.ts';

afterEach(() => vi.unstubAllGlobals());

test('forwards FetchInit onto runtime fetch and drops explicit undefined slots', async () => {
  let observedUrl: string | undefined;
  let observedInit: RequestInit | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    observedUrl = url;
    observedInit = init;
    return new Response('ok');
  }));

  const body = new TextEncoder().encode('payload');
  const controller = new AbortController();
  const response = await cloudflareFetch('https://example.com/v1/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: controller.signal,
  });

  expect(response.status).toBe(200);
  expect(observedUrl).toBe('https://example.com/v1/chat');
  expect(observedInit?.body).toBe(body);
  expect(observedInit?.signal).toBe(controller.signal);

  await cloudflareFetch('https://example.com/get', {
    method: 'GET',
    body: undefined,
    signal: undefined,
  });
  expect('body' in (observedInit ?? {})).toBe(false);
  expect('signal' in (observedInit ?? {})).toBe(false);
});

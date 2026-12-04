import { expect, test } from 'vitest';

import { directFetcher, dispatchUpstreamFetch } from '../src/options.ts';
import { withMockedFetch } from '@floway-dev/test-utils';

test('directFetcher forwards FetchInit through fetch and strips explicit undefined signal', async () => {
  let observedMethod = '';
  let observedBody = '';
  let observedHeader = '';

  const response = await withMockedFetch(async request => {
    observedMethod = request.method;
    observedBody = await request.text();
    observedHeader = request.headers.get('x-test') ?? '';
    return new Response('ok', { status: 200 });
  }, async () => await directFetcher('https://example.test/v1/ping', {
    method: 'POST',
    headers: [['x-test', 'floway']],
    body: new TextEncoder().encode('hello'),
    signal: undefined,
  }));

  expect(response.status).toBe(200);
  expect(observedMethod).toBe('POST');
  expect(observedBody).toBe('hello');
  expect(observedHeader).toBe('floway');
});

test('dispatchUpstreamFetch rejects a timing wrapper that dispatches twice', async () => {
  await expect(dispatchUpstreamFetch({
    fetcher: () => Promise.resolve(new Response('ok')),
    wrapUpstreamCall: async dispatch => {
      await dispatch();
      return await dispatch();
    },
  }, 'https://example.com', { method: 'POST', body: 'payload' })).rejects.toThrow();
});

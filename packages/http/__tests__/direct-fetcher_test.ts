import { expect, test } from 'vitest';

import { directFetcher } from '../src/direct-fetcher.ts';

test('directFetcher forwards FetchInit through fetch and strips explicit undefined signal', async () => {
  let observedMethod = '';
  let observedBody = '';
  let observedHeader = '';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request && init === undefined ? input : new Request(input, init);
    observedMethod = request.method;
    observedBody = await request.text();
    observedHeader = request.headers.get('x-test') ?? '';
    return new Response('ok', { status: 200 });
  };

  try {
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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

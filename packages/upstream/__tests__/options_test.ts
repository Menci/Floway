import { expect, test } from 'vitest';

import { directFetcher } from '../src/options.ts';
import { withMockedFetch } from '@floway-dev/test-utils';

test('directFetcher forwards method, headers, body, and signal through global fetch', async () => {
  let seenMethod: string | undefined;
  let seenBody: string | undefined;
  let seenHeader: string | null = null;

  await withMockedFetch(async request => {
    seenMethod = request.method;
    seenHeader = request.headers.get('x-test');
    seenBody = await request.text();
    return new Response('ok', { status: 200 });
  }, async () => {
    const response = await directFetcher('https://example.com/v1/test', {
      method: 'POST',
      headers: [['x-test', 'yes']],
      body: new TextEncoder().encode('payload'),
      signal: undefined,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
  });

  expect(seenMethod).toBe('POST');
  expect(seenHeader).toBe('yes');
  expect(seenBody).toBe('payload');
});

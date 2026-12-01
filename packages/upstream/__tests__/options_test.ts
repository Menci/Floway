import { expect, test, vi } from 'vitest';

import { directFetcher } from '../src/options.ts';

test('directFetcher forwards normalized RequestInit to global fetch', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('ok'));
  try {
    const controller = new AbortController();
    const response = await directFetcher('https://example.com/v1/test', {
      method: 'POST',
      headers: [['x-test', '1']],
      body: undefined,
      signal: controller.signal,
    });

    expect(await response.text()).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://example.com/v1/test');
    expect(init).toEqual({
      method: 'POST',
      headers: [['x-test', '1']],
      signal: controller.signal,
    });
    expect(Object.hasOwn(init!, 'body')).toBe(false);
  } finally {
    fetchSpy.mockRestore();
  }
});

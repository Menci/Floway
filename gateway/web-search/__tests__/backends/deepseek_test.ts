import { expect, test, vi } from 'vitest';

import { testWebSearchConfigConnection } from '../../src/backend.ts';
import { createDeepSeekWebSearchBackend } from '../../src/backends/deepseek.ts';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../../src/config.ts';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

test('DeepSeek sends text operators and maps summaries, dates and image sources', async () => {
  const calls: Request[] = [];
  const page = { title: 'Guide', url: 'https://example.com/guide', date: '2026-04-01T00:00:00+08:00' };
  const backend = createDeepSeekWebSearchBackend('test', {
    fetch: async (input, init) => {
      calls.push(new Request(input, init));
      return calls.length === 1
        ? jsonResponse({
            type: 'text',
            results: [
              null, { ...page, url: 'file:///tmp/x' },
              { ...page, date: '2026-04-01T07:59:59+08:00' },
              { ...page, date: '2026-04-01T20:00:01+08:00' },
              { ...page, summary: 'Details', snippet: 'Preview' },
            ],
          })
        : jsonResponse({
            type: 'text_to_image',
            results: [
              { ...page, image: { originurl: 'data:image/png,invalid' } },
              { ...page, url: 'ftp://example.com/', image: { originurl: 'https://example.com/b.jpg' } },
              { ...page, image: { originurl: 'https://example.com/a.jpg', image_alt: 'View' } },
              { ...page, image: { originurl: '/a.jpg', url: 'https://images.example/temporary' } },
              { ...page, image: { url: 'data:image/png,invalid', thumbnail_url: 'https://images.example/thumb' } },
            ],
          });
    },
  });
  const request = {
    query: ' guide ', allowedDomains: ['example.com', 'example.org'], blockedDomains: ['news.example.org'],
    language: 'zh-Hans', publishedAfter: '2026-04-01T00:00:00Z', publishedBefore: '2026-04-01T12:00:00Z', maxResults: 80,
  };
  expect(await backend.search(request)).toEqual({
    type: 'ok', results: [{ title: page.title, url: page.url, content: [{ type: 'text', text: 'Details' }], pageAge: page.date }],
  });
  expect(await backend.searchImages(request)).toEqual({
    type: 'ok',
    images: [
      { imageUrl: 'https://example.com/a.jpg', sourceUrl: page.url, title: page.title, domain: 'example.com', description: 'View' },
      { imageUrl: 'https://images.example/temporary', sourceUrl: page.url, title: page.title, domain: 'example.com', destinationHost: null },
      { imageUrl: 'https://images.example/thumb', sourceUrl: page.url, title: page.title, domain: 'example.com', destinationHost: null },
    ],
  });
  expect(calls[0].url).toBe('https://api.deepseek.com/v1/tools/search');
  expect(calls[0].headers.get('authorization')).toBe('Bearer test');
  expect(await calls[0].json()).toEqual({
    type: 'text', query: 'guide site:example.com OR site:example.org -site:news.example.org lang:zh after:2026-04-01 before:2026-04-01', count: 50,
  });
  expect(await calls[1].json()).toEqual({ type: 'text_to_image', query: 'guide', count: 50 });
});

test('DeepSeek uses inclusive publication days across midnight and omits unrepresentable date hints', async () => {
  const queries: string[] = [];
  const backend = createDeepSeekWebSearchBackend('test', {
    fetch: async (_, init) => {
      const { type, query } = JSON.parse(String(init?.body));
      queries.push(query);
      const results = ['2026-04-01', '2026-04-02', '2026-04-03'].map(day => ({
        title: day, url: `https://example.com/${day}`, date: `${day}T00:00:00+08:00`,
        image: { originurl: `https://example.com/${day}.jpg` },
      }));
      return jsonResponse({ type, results });
    },
  });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-04-01T16:01:00Z'));
  try {
    expect(await backend.search({ query: 'today', recencyDays: 0 })).toMatchObject({
      results: [{ title: '2026-04-02' }],
    });
    expect(await backend.search({ query: 'recent', recencyDays: 1 })).toMatchObject({
      results: [{ title: '2026-04-01' }, { title: '2026-04-02' }],
    });
    expect(await backend.searchImages({ query: 'photo', recencyDays: 0 })).toMatchObject({
      images: [{ title: '2026-04-02' }],
    });
    await backend.search({ query: 'wide', publishedAfter: '0000-01-01T00:00:00Z', publishedBefore: '9999-12-31T23:59:59Z' });
    expect(queries).toEqual([
      'today after:2026-04-02 before:2026-04-02',
      'recent after:2026-04-01 before:2026-04-02',
      'photo',
      'wide',
    ]);
  } finally {
    clock.mockRestore();
  }
});

test('DeepSeek rejects invalid result counts before sending a request', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const backend = createDeepSeekWebSearchBackend('test', { fetch });
  for (const maxResults of [0, -1, 1.5, NaN, Infinity]) {
    expect(await backend.search({ query: 'guide', maxResults })).toMatchObject({
      type: 'error', error: { code: 'invalid_tool_input' },
    });
  }
  expect(fetch).not.toHaveBeenCalled();
});

test('DeepSeek Fetch keeps per-URL errors and truncates Markdown on UTF-8 boundaries', async () => {
  const urls = ['https://example.com/a', 'https://example.com/b'];
  const backend = createDeepSeekWebSearchBackend('test-only-key', {
    fetch: async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe('https://api.deepseek.com/v1/tools/fetch');
      const { url } = await request.json();
      if (url === 'https://example.com/offline') throw new Error(`Offline ${request.headers.get('authorization')}`);
      return url === urls[0]
        ? jsonResponse({ title: 'A', content: '一二' })
        : jsonResponse({ error: { message: 'Missing' } }, 404);
    },
  });
  expect(await backend.fetchPage({ urls, maxBytes: 4 })).toEqual({
    type: 'ok',
    pages: [{ url: urls[0], requestedUrl: urls[0], title: 'A', content: '一', truncated: true, fullContentBytes: 6 }],
    failures: [{ url: urls[1], error: { code: 'unavailable', message: 'Missing' } }],
  });
  expect(await backend.fetchPage({ urls: ['https://example.com/offline'], maxBytes: 4 })).toEqual({
    type: 'error', error: { code: 'unavailable', message: 'Offline Bearer [REDACTED]' },
  });
});

test('DeepSeek connection errors redact the echoed search credential', async () => {
  const result = await withMockedFetch(
    request => jsonResponse({ error: { message: `Invalid ${request.headers.get('authorization')}` } }, 401),
    () => testWebSearchConfigConnection({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'deepseek', deepseek: { apiKey: 'test-only-key' } }),
  );
  expect(result).toMatchObject({ ok: false, error: { code: 'unavailable', message: 'Invalid Bearer [REDACTED]' } });
});

test('DeepSeek omits oversized domain hints and retries transient errors before accepting empty results', async () => {
  const calls: Request[] = [];
  const backend = createDeepSeekWebSearchBackend('test', {
    fetch: async (input, init) => {
      calls.push(new Request(input, init));
      return calls.length === 1 ? jsonResponse({}, 429) : jsonResponse({ type: 'text', results: [] });
    },
  });
  vi.useFakeTimers();
  try {
    const pending = backend.search({ query: 'guide', language: 'fr', allowedDomains: Array.from({ length: 600 }, (_, i) => `${i}.example.com`) });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ type: 'ok', results: [] });
    expect(calls).toHaveLength(2);
    expect(await calls[1].json()).toMatchObject({ query: 'guide lang:fr' });
  } finally {
    vi.useRealTimers();
  }
});

test('DeepSeek distinguishes malformed search results from cancellation during a retry', async () => {
  const controller = new AbortController();
  const backend = createDeepSeekWebSearchBackend('test', {
    fetch: async (_, init) => {
      if (init?.signal) {
        controller.abort(new Error('cancelled'));
        return jsonResponse({}, 503);
      }
      return jsonResponse({ type: 'text_to_image', results: [{ title: 'Bad', url: 'https://example.com', image: { url: 'file:///tmp/a' } }] });
    },
  });
  expect(await backend.search({ query: 'test' })).toMatchObject({ type: 'error', error: { code: 'unavailable' } });
  expect(await backend.searchImages({ query: 'test' })).toMatchObject({ type: 'error', error: { code: 'unavailable' } });
  await expect(backend.search({ query: 'test', signal: controller.signal })).rejects.toThrow('cancelled');
});

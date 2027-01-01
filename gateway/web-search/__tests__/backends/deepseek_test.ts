import { expect, test, vi } from 'vitest';

import { createDeepSeekWebSearchBackend } from '../../src/backends/deepseek.ts';
import { jsonResponse } from '@floway-dev/test-utils';

const page = { title: 'Guide', url: 'https://example.com/guide', date: '2026-04-01T00:00:00+08:00' };

test('DeepSeek keeps overlapping publication days and filters precise timestamps', async () => {
  const results = [
    { ...page, url: 'file:///tmp/x' },
    { ...page, date: 'not-a-date' },
    { ...page, date: '2026-04-01T07:59:59+08:00' },
    { ...page, date: '2026-04-01T20:00:01+08:00' },
    { ...page, summary: 'Details', snippet: 'Preview' },
    { ...page, date: '2026-04-01t00:00:00z', snippet: 'Start' },
    { ...page, date: null, snippet: 'Undated' },
  ];
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse({ type: 'text', results }));
  const backend = createDeepSeekWebSearchBackend('test', { fetch });
  const result = await backend.search({
    query: ' guide ', allowedDomains: ['example.com', 'example.org'], blockedDomains: ['news.example.org'],
    language: 'zh-Hans', publishedAfter: '2026-04-01T00:00:00Z', publishedBefore: '2026-04-01T12:00:00Z',
  });
  const request = new Request(...fetch.mock.calls[0]);
  expect(request.url).toBe('https://api.deepseek.com/v1/tools/search');
  expect(request.headers.get('authorization')).toBe('Bearer test');
  expect(await request.json()).toMatchObject({
    type: 'text', query: 'guide site:example.com OR site:example.org -site:news.example.org lang:zh after:2026-04-01 before:2026-04-01',
  });
  expect(result).toEqual({
    type: 'ok',
    results: [
      { title: page.title, url: page.url, content: [{ type: 'text', text: 'Details' }], pageAge: page.date },
      { title: page.title, url: page.url, content: [{ type: 'text', text: 'Start' }], pageAge: '2026-04-01t00:00:00z' },
    ],
  });
});

test('DeepSeek caps usable images and returns temporary links as direct URLs', async () => {
  const results = [
    { ...page, date: '0', image: { originurl: 'https://example.com/bad.jpg' } },
    { ...page, date: '2026-02-30T00:00:00+08:00', image: { originurl: 'https://example.com/bad.jpg' } },
    { ...page, image: { originurl: 'data:image/png,invalid' } },
    { ...page, date: null, image: { originurl: '/a.jpg', url: 'https://images.example/temporary' } },
    { ...page, image: { url: 'data:image/png,invalid', thumbnail_url: 'https://images.example/thumb' } },
    ...Array.from({ length: 50 }, (_, i) => ({ ...page, image: { originurl: `https://example.com/${i}.jpg`, image_alt: 'View' } })),
  ];
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse({ type: 'text_to_image', results }));
  const backend = createDeepSeekWebSearchBackend('test', { fetch });
  const result = await backend.searchImages({ query: 'photo', allowedDomains: ['example.com'], maxResults: 80 });
  expect(await new Request(...fetch.mock.calls[0]).json()).toEqual({ type: 'text_to_image', query: 'photo', count: 50 });
  if (result.type !== 'ok') throw new Error(result.error.message);
  expect(result.images).toHaveLength(50);
  const source = { sourceUrl: page.url, domain: 'example.com', title: page.title };
  expect(result.images.slice(0, 3)).toEqual([
    { ...source, imageUrl: 'https://images.example/temporary' },
    { ...source, imageUrl: 'https://images.example/thumb' },
    { ...source, imageUrl: 'https://example.com/0.jpg', description: 'View' },
  ]);
});

test('DeepSeek applies recency across UTC+8 midnight and omits unrepresentable date hints', async () => {
  const queries: string[] = [];
  const results = ['2026-04-01', '2026-04-02', '2026-04-03'].map(day => ({
    ...page, title: day, date: `${day}T00:00:00+08:00`, image: { originurl: `https://example.com/${day}.jpg` },
  }));
  const backend = createDeepSeekWebSearchBackend('test', {
    fetch: async (_, init) => {
      const { type, query } = JSON.parse(String(init?.body));
      queries.push(query);
      return jsonResponse({ type, results });
    },
  });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-04-01T16:01:00Z'));
  try {
    const today = [{ title: '2026-04-02' }];
    expect(await backend.search({ query: 'today', recencyDays: 0 })).toMatchObject({ results: today });
    expect(await backend.searchImages({ query: 'photo', recencyDays: 0 })).toMatchObject({ images: today });
    expect(await backend.search({ query: 'recent', recencyDays: 1 })).toMatchObject({ results: [{ title: '2026-04-01' }, ...today] });
    await backend.search({ query: 'wide', publishedAfter: '0000-01-01T00:00:00Z', publishedBefore: '9999-12-31T23:59:59Z' });
    expect(queries).toEqual([
      'today after:2026-04-02 before:2026-04-02', 'photo',
      'recent after:2026-04-01 before:2026-04-02', 'wide',
    ]);
  } finally {
    clock.mockRestore();
  }
});

test('DeepSeek Fetch truncates Markdown per URL and redacts transport failures', async () => {
  const urls = ['https://example.com/a', 'https://example.com/b'];
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(jsonResponse({ title: 'A', content: '一二' }))
    .mockResolvedValueOnce(jsonResponse({ error: { message: 'Missing' } }, 404))
    .mockRejectedValueOnce(new Error('Offline Bearer test-only-key'));
  const backend = createDeepSeekWebSearchBackend('test-only-key', { fetch });
  expect(await backend.fetchPage({ urls, maxBytes: 4 })).toEqual({
    type: 'ok',
    pages: [{ url: urls[0], requestedUrl: urls[0], title: 'A', content: '一', truncated: true, fullContentBytes: 6 }],
    failures: [{ url: urls[1], error: { code: 'unavailable', message: 'Missing' } }],
  });
  expect(fetch.mock.calls.map(([endpoint, init]) => [endpoint, JSON.parse(String(init?.body))]))
    .toEqual(urls.map(url => ['https://api.deepseek.com/v1/tools/fetch', { url }]));
  expect(await backend.fetchPage({ urls: [urls[0]], maxBytes: 4 })).toMatchObject({ error: { message: 'Offline Bearer [REDACTED]' } });
});

test('DeepSeek drops oversized domain hints and stops retrying when cancelled', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(jsonResponse({}, 429))
    .mockResolvedValueOnce(jsonResponse({ type: 'text', results: [] }))
    .mockResolvedValueOnce(jsonResponse({}, 503));
  const backend = createDeepSeekWebSearchBackend('test', { fetch });
  vi.useFakeTimers();
  try {
    const pending = backend.search({ query: 'guide', language: 'fr', allowedDomains: Array.from({ length: 600 }, (_, i) => `${i}.example.com`) });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ type: 'ok', results: [] });
    expect(await new Request(...fetch.mock.calls[1]).json()).toMatchObject({ query: 'guide lang:fr' });

    const controller = new AbortController();
    const retry = backend.search({ query: 'guide', signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('cancelled'));
    await expect(retry).rejects.toBe(controller.signal.reason);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

test('DeepSeek distinguishes missing image links from malformed results', async () => {
  const withImage = (image: object) => createDeepSeekWebSearchBackend('test', {
    fetch: async () => jsonResponse({ type: 'text_to_image', results: [{ ...page, image }] }),
  });
  const noLinks = { image_alt: '', url: null, thumbnail_url: null };
  const empty = withImage(noLinks);
  const invalid = withImage({ url: 'file:///tmp/a' });
  const query = { query: 'test' };
  expect(await empty.searchImages(query)).toEqual({ type: 'ok', images: [] });
  expect(await withImage({ ...noLinks, originurl: '/a.jpg' }).searchImages(query)).toEqual({ type: 'ok', images: [] });
  expect(await empty.search(query)).toMatchObject({ type: 'error', error: { code: 'unavailable' } });
  expect(await invalid.searchImages(query)).toMatchObject({ type: 'error', error: { code: 'unavailable' } });
});

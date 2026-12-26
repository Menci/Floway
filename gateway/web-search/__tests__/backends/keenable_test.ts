import { test } from 'vitest';

import { createKeenableWebSearchBackend } from '../../src/backends/keenable.ts';
import { assertEquals } from '@floway-dev/test-utils';

test('Keenable search sends X-API-Key POST and maps snippet + published_at', async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const backend = createKeenableWebSearchBackend('kn_test_key', {
    fetch: async (input, init = {}) => {
      seen.push({ url: String(input), init });
      return new Response(JSON.stringify({
        results: [
          {
            title: 'Keenable Docs',
            url: 'https://docs.keenable.ai/',
            snippet: 'Search API reference',
            published_at: '2026-12-25T10:00:00Z',
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const result = await backend.search({ query: 'keenable docs', maxResults: 3 });
  assertEquals(result, {
    type: 'ok',
    results: [
      {
        source: 'https://docs.keenable.ai/',
        title: 'Keenable Docs',
        pageAge: '2026-12-25T10:00:00Z',
        content: [{ type: 'text', text: 'Search API reference' }],
      },
    ],
  });
  assertEquals(seen[0]?.url, 'https://api.keenable.ai/v1/search');
  assertEquals(seen[0]?.init.method, 'POST');
  assertEquals(seen[0]?.init.body, JSON.stringify({ query: 'keenable docs', max_results: 3 }));
});

test('Keenable fetchPage returns pages and per-URL failures from /v1/fetch', async () => {
  const backend = createKeenableWebSearchBackend('kn_test_key', {
    fetch: async () => new Response(JSON.stringify({
      status: 'ok',
      results: [
        { status: 'ok', url: 'https://example.com/a', title: 'Page A', content: 'Hello world' },
        { status: 'failed', url: 'https://example.com/b', error: { message: 'timeout' } },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });

  const result = await backend.fetchPage!({ urls: ['https://example.com/a', 'https://example.com/b'] });
  assertEquals(result, {
    type: 'ok',
    pages: [
      {
        url: 'https://example.com/a',
        title: 'Page A',
        content: 'Hello world',
        truncated: false,
        fullContentBytes: 11,
      },
    ],
    failures: [
      {
        url: 'https://example.com/b',
        errorCode: 'unavailable',
        message: 'timeout',
      },
    ],
  });
});

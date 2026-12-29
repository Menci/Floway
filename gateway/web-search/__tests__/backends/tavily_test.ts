import { test } from 'vitest';

import { createTavilyWebSearchBackend } from '../../src/backends/tavily.ts';
import { assertEquals, assertRejects, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

test('createTavilyWebSearchBackend sends bearer auth and domain filters', async () => {
  let request: Request | undefined;

  await withMockedFetch(
    incoming => {
      request = incoming;
      return jsonResponse({
        results: [
          {
            title: 'React',
            url: 'https://react.dev',
            content: 'Official React documentation',
            published_date: '2026-04-01',
            score: 0.75,
          },
        ],
      });
    },
    async () => {
      const provider = createTavilyWebSearchBackend('tvly-test');
      const result = await provider.search({
        query: 'React documentation',
        allowedDomains: ['react.dev'],
        blockedDomains: ['example.com'],
        userLocation: { country: 'US' },
      });

      assertEquals(request?.url, 'https://api.tavily.com/search');
      assertEquals(request?.headers.get('authorization'), 'Bearer tvly-test');
      const body = JSON.parse(await request!.text());
      assertEquals(body.query, 'React documentation');
      assertEquals(body.country, 'US');
      assertEquals(body.include_domains, ['react.dev']);
      assertEquals(body.exclude_domains, ['example.com']);
      assertEquals(body.max_results, 10);
      assertEquals(result.type, 'ok');
      if (result.type !== 'ok') {
        throw new Error('expected successful Tavily result');
      }
      assertEquals(result.results[0].url, 'https://react.dev');
      assertEquals(result.results[0].publishedAt, '2026-04-01');
      assertEquals(result.results[0].score, 0.75);
    },
  );
});

test('createTavilyWebSearchBackend requests strict cache mode when live access is disabled', async () => {
  const bodies: Record<string, unknown>[] = [];
  await withMockedFetch(
    async incoming => {
      bodies.push(JSON.parse(await incoming.text()) as Record<string, unknown>);
      return jsonResponse({ results: [] });
    },
    async () => {
      const provider = createTavilyWebSearchBackend('tvly-test');
      await provider.search({ query: 'React', access: 'cached' });
      await provider.search({ query: 'React', access: 'indexed' });
      await provider.search({ query: 'React', access: 'live' });
      assertEquals(bodies.map(body => body.max_age_hours), [-1, -1, undefined]);
    },
  );
});

test('createTavilyWebSearchBackend maps recencyDays to a publish-date window', async () => {
  for (const [days, expected] of [[1, 'day'], [3, 'week'], [10, 'month'], [400, 'year']] as const) {
    let request: Request | undefined;
    await withMockedFetch(
      incoming => {
        request = incoming;
        return jsonResponse({ results: [] });
      },
      async () => {
        const provider = createTavilyWebSearchBackend('tvly-test');
        await provider.search({ query: 'React', recencyDays: days });
        const body = JSON.parse(await request!.text());
        assertEquals(body.time_range, expected);
      },
    );
  }
});

test('createTavilyWebSearchBackend maps date range, language, and searchImages', async () => {
  let request: Request | undefined;
  await withMockedFetch(
    incoming => {
      request = incoming;
      return jsonResponse({
        results: [
          {
            title: 'Eiffel Tower',
            url: 'https://paris.example.com/eiffel',
            content: 'Iron lattice tower.',
            images: [{ url: 'https://cdn.example.com/eiffel-1.jpg', description: 'Night view' }],
          },
          {
            title: 'Blank Source',
            url: '   ',
            content: 'No source url.',
            images: [{ url: 'https://img.example.com/blank-host.jpg' }],
          },
        ],
        images: [
          { url: 'https://cdn.example.com/eiffel-1.jpg', description: 'Duplicate' },
          { url: 'https://cdn.example.com/eiffel-2.jpg', description: 'Day view' },
        ],
      });
    },
    async () => {
      const provider = createTavilyWebSearchBackend('tvly-test');
      const result = await provider.searchImages({
        query: 'Eiffel Tower',
        publishedAfter: '2025-01-01T00:00:00Z',
        publishedBefore: '2025-12-31T23:59:59Z',
        recencyDays: 7,
        language: 'fr-FR',
        userLocation: { coordinates: { latitude: 48.8584, longitude: 2.2945 } },
      });

      const body = JSON.parse(await request!.text());
      assertEquals(body.start_date, '2025-01-01');
      assertEquals(body.end_date, '2025-12-31');
      assertEquals(body.time_range, undefined);
      assertEquals(body.language, 'fr');
      assertEquals(body.include_images, true);
      assertEquals(body.include_image_descriptions, true);
      if (result.type !== 'ok') throw new Error('expected ok');
      assertEquals(result.images, [
        {
          imageUrl: 'https://cdn.example.com/eiffel-1.jpg',
          sourceUrl: 'https://paris.example.com/eiffel',
          title: 'Eiffel Tower',
          domain: 'paris.example.com',
          description: 'Night view',
        },
        {
          imageUrl: 'https://img.example.com/blank-host.jpg',
          title: 'Blank Source',
          domain: 'img.example.com',
        },
        {
          imageUrl: 'https://cdn.example.com/eiffel-2.jpg',
          domain: 'cdn.example.com',
          description: 'Day view',
        },
      ]);

      await assertRejects(
        () => provider.search({
          query: 'Eiffel Tower',
          publishedAfter: '2026-01-01T00:00:00Z',
          publishedBefore: '2025-01-01T00:00:00Z',
        }),
        RangeError,
      );
    },
  );
});

test('Tavily fetchPage batches multiple URLs into one extract call', async () => {
  let capturedRequest: Request | undefined;

  await withMockedFetch(
    incoming => {
      capturedRequest = incoming;
      return jsonResponse({
        results: [
          { url: 'https://a.com', raw_content: 'A body' },
          { url: 'https://b.com', raw_content: 'B body' },
        ],
        failed_results: [],
        response_time: 0.1,
        request_id: 'req-1',
      });
    },
    async () => {
      const provider = createTavilyWebSearchBackend('tvly-test');
      const result = await provider.fetchPage({ urls: ['https://a.com', 'https://b.com'] });

      assertEquals(capturedRequest?.url, 'https://api.tavily.com/extract');
      assertEquals(capturedRequest?.headers.get('authorization'), 'Bearer tvly-test');
      const body = JSON.parse(await capturedRequest!.text());
      assertEquals(body, {
        urls: ['https://a.com', 'https://b.com'],
        extract_depth: 'basic',
        format: 'markdown',
      });
      assertEquals(result, {
        type: 'ok',
        pages: [
          { url: 'https://a.com', content: 'A body', truncated: false, fullContentBytes: 6 },
          { url: 'https://b.com', content: 'B body', truncated: false, fullContentBytes: 6 },
        ],
        failures: [],
      });
    },
  );
});

test('Tavily fetchPage honors caller-supplied maxBytes above default 10 KiB cap', async () => {
  const longBody = 'x'.repeat(20_000);
  await withMockedFetch(
    () => jsonResponse({
      results: [{ url: 'https://long.example.com', raw_content: longBody }],
      failed_results: [],
    }),
    async () => {
      const provider = createTavilyWebSearchBackend('tvly-test');
      const result = await provider.fetchPage({ urls: ['https://long.example.com'], maxBytes: 15_000 });
      if (result.type !== 'ok') throw new Error('expected ok');
      assertEquals(result.pages[0]!.content.length, 15_000);
      assertEquals(result.pages[0]!.truncated, true);
      assertEquals(result.pages[0]!.fullContentBytes, 20_000);
      await assertRejects(
        () => provider.fetchPage({ urls: ['https://long.example.com'], maxBytes: 0 }),
        RangeError,
      );
    },
  );
});

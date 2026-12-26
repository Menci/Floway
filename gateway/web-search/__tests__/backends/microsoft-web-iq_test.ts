import { expect, test } from 'vitest';

import { createMicrosoftWebIqWebSearchBackend } from '../../src/backends/microsoft-web-iq.ts';
import { FakeTime } from '@floway-dev/gateway-runtime/testing';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

test('createMicrosoftWebIqWebSearchBackend calls v3 search/web with passage content', async () => {
  let request: Request | undefined;

  await withMockedFetch(
    incoming => {
      request = incoming;
      return jsonResponse({
        webResults: [
          {
            title: 'React',
            url: 'https://react.dev',
            content: 'Official React documentation',
            lastUpdatedAt: '2026-04-01T00:00:00Z',
            crawledAt: '2026-04-02T00:00:00Z',
          },
        ],
      });
    },
    async () => {
      const provider = createMicrosoftWebIqWebSearchBackend('ms-test');
      const result = await provider.search({
        query: 'React documentation',
        allowedDomains: ['react.dev', 'example.com OR site:evil.com'],
        blockedDomains: ['example.com', 'bad.com test'],
        userLocation: {
          country: 'GB',
          region: 'WA',
        },
      });

      assertEquals(request?.url, 'https://api.microsoft.ai/v3/search/web');
      assertEquals(request?.headers.get('x-apikey'), 'ms-test');
      const body = JSON.parse(await request!.text());
      assertEquals(body.query, 'React documentation site:react.dev -site:example.com');
      assertEquals(body.count, 10);
      assertEquals(body.contentFormat, 'passage');
      assertEquals(body.region, 'GB');
      assertEquals(result.type, 'ok');
      if (result.type !== 'ok') {
        throw new Error('expected successful Microsoft Web IQ result');
      }
      assertEquals(result.results[0].crawledAt, '2026-04-02T00:00:00Z');
      assertEquals(result.results[0].updatedAt, '2026-04-01T00:00:00Z');
    },
  );
});

test('createMicrosoftWebIqWebSearchBackend forwards language, coordinates, freshness interval, and image search', async () => {
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];

  await withMockedFetch(
    async incoming => {
      const body = JSON.parse(await incoming.text());
      captured.push({ url: incoming.url, body });
      if (incoming.url.endsWith('/images')) {
        return jsonResponse({
          imageResults: [
            {
              title: 'Mount Fuji',
              url: 'https://cdn.example.com/fuji.jpg',
              hostPageUrl: 'https://japan.example.com/fuji',
              caption: 'Snow-capped volcano',
            },
          ],
        });
      }
      return jsonResponse({
        webResults: [
          {
            title: 'Mount Fuji Guide',
            url: 'https://japan.example.com/fuji',
            content: 'Tallest peak in Japan.',
          },
        ],
      });
    },
    async () => {
      const provider = createMicrosoftWebIqWebSearchBackend('ms-test');
      const sharedRequest = {
        query: 'Mount Fuji',
        language: 'ja-JP',
        publishedAfter: '2025-01-01T00:00:00.000Z',
        publishedBefore: '2025-12-31T23:59:59.000Z',
        userLocation: {
          country: 'JP',
          coordinates: { latitude: 35.3606, longitude: 138.7274 },
        },
      };
      const [webResult, imageResult] = await Promise.all([
        provider.search(sharedRequest),
        provider.searchImages(sharedRequest),
      ]);

      const webCall = captured.find(c => c.url === 'https://api.microsoft.ai/v3/search/web');
      const imgCall = captured.find(c => c.url === 'https://api.microsoft.ai/v3/search/images');
      assertEquals(webCall?.body.language, 'ja');
      assertEquals(webCall?.body.location, 'lat:35.3606;long:138.7274');
      assertEquals(webCall?.body.freshness, '2025-01-01T00:00:00Z/2025-12-31T23:59:59Z');
      assertEquals(imgCall?.body.language, 'ja');
      assertEquals(imgCall?.body.region, 'JP');
      assertEquals(imgCall?.body.maxResults, 10);
      if (webResult.type !== 'ok') throw new Error('expected web ok');
      if (imageResult.type !== 'ok') throw new Error('expected image ok');
      assertEquals(webResult.results.length, 1);
      assertEquals(imageResult.images, [
        {
          imageUrl: 'https://cdn.example.com/fuji.jpg',
          sourceUrl: 'https://japan.example.com/fuji',
          title: 'Mount Fuji',
          domain: 'japan.example.com',
          description: 'Snow-capped volcano',
        },
      ]);
    },
  );
});

test('createMicrosoftWebIqWebSearchBackend returns too_many_requests after four by-design 429 retries and ignores retryAfter', async () => {
  const fakeTime = new FakeTime();
  const attemptTimes: number[] = [];

  try {
    await withMockedFetch(
      () => {
        attemptTimes.push(Date.now());
        return jsonResponse({ message: 'rate limited', retryAfter: '60s' }, 429);
      },
      async () => {
        const provider = createMicrosoftWebIqWebSearchBackend('ms-test');
        const resultPromise = provider.search({ query: 'React documentation' });

        fakeTime.runMicrotasks();
        assertEquals(attemptTimes.length, 1);

        await fakeTime.tickAsync(1000);
        assertEquals(attemptTimes.length, 2);

        await fakeTime.tickAsync(2000);
        assertEquals(attemptTimes.length, 3);

        await fakeTime.tickAsync(4000);
        assertEquals(attemptTimes.length, 4);

        await fakeTime.tickAsync(8000);

        assertEquals(await resultPromise, {
          type: 'error',
          errorCode: 'too_many_requests',
          upstreamStatus: 429,
          message: 'rate limited',
        });
        assertEquals(attemptTimes.length, 5);
        assertEquals(
          attemptTimes.map(time => time - attemptTimes[0]),
          [0, 1000, 3000, 7000, 15000],
        );
      },
    );
  } finally {
    fakeTime.restore();
  }
});

test('createMicrosoftWebIqWebSearchBackend surfaces the envelope userMessage rather than raw JSON', async () => {
  // Shape captured from POST https://api.microsoft.ai/v3/search/web with an
  // invalid key. None of its keys are the generic ones, so without the
  // envelope rung the operator would read the whole body.
  await withMockedFetch(
    () => jsonResponse({
      errorCode: 'AuthInvalidApiKey',
      errorCategory: 'UserError',
      userMessage: 'Invalid API key provided.',
      technicalDetails: 'Invalid API key',
      retryAfter: null,
      requestId: '6a68d5eb52c34a62a2d8a4c09c6d2dd2',
      traceId: '6a68d5eb52c34a62a2d8a4c09c6d2dd2',
    }, 401),
    async () => {
      const provider = createMicrosoftWebIqWebSearchBackend('ms-test');
      assertEquals(await provider.search({ query: 'React documentation' }), {
        type: 'error',
        errorCode: 'unavailable',
        upstreamStatus: 401,
        message: 'Invalid API key provided.',
      });
    },
  );
});

test('Microsoft Web IQ fetchPage issues one /v3/browse call per URL in parallel', async () => {
  const callBodies: Array<Record<string, unknown>> = [];

  await withMockedFetch(
    async incoming => {
      const body = JSON.parse(await incoming.text());
      callBodies.push(body);
      return jsonResponse({
        url: body.url,
        title: 'T',
        content: `body of ${body.url}`,
        crawledAt: '2026-05-24T00:00:00Z',
      });
    },
    async () => {
      const provider = createMicrosoftWebIqWebSearchBackend('ms-test');
      const result = await provider.fetchPage({ urls: ['https://a.com', 'https://b.com'] });

      assertEquals(callBodies.length, 2);
      const urlsCalled = callBodies.map(b => b.url).sort();
      assertEquals(urlsCalled, ['https://a.com', 'https://b.com']);
      if (result.type !== 'ok') throw new Error('expected ok');
      assertEquals(result.pages.length, 2);
      assertEquals(result.failures, []);
      const pagesByUrl = Object.fromEntries(result.pages.map(p => [p.url, p]));
      assertEquals(pagesByUrl['https://a.com'].content, 'body of https://a.com');
      assertEquals(pagesByUrl['https://a.com'].title, 'T');
      assertEquals(pagesByUrl['https://a.com'].truncated, false);
    },
  );
});

test('Microsoft Web IQ fetchPage treats HTTP 202 as a per-URL failure (cold cache)', async () => {
  await withMockedFetch(
    () => jsonResponse({ retryAfter: '30' }, 202),
    async () => {
      const provider = createMicrosoftWebIqWebSearchBackend('ms-test');
      const result = await provider.fetchPage({ urls: ['https://cold.com'] });
      if (result.type !== 'ok') throw new Error('expected ok');
      expect(result.failures).toMatchObject([{ url: 'https://cold.com', errorCode: 'unavailable' }]);
      assertEquals(result.pages, []);
    },
  );
});

test('Microsoft Web IQ fetchPage scales browse maxLength and honors custom maxBytes', async () => {
  let capturedBody: Record<string, unknown> | undefined;
  const longBody = 'z'.repeat(70_000);
  await withMockedFetch(
    async incoming => {
      capturedBody = JSON.parse(await incoming.text());
      return jsonResponse({ url: 'https://long.example.com', title: 'Long', content: longBody });
    },
    async () => {
      const provider = createMicrosoftWebIqWebSearchBackend('ms-test');
      const result = await provider.fetchPage({ urls: ['https://long.example.com'], maxBytes: 65_536 });
      assertEquals(capturedBody?.maxLength, 65_536);
      if (result.type !== 'ok') throw new Error('expected ok');
      assertEquals(result.pages[0]!.content.length, 65_536);
      assertEquals(result.pages[0]!.truncated, true);
      assertEquals(result.pages[0]!.fullContentBytes, 70_000);
    },
  );
});

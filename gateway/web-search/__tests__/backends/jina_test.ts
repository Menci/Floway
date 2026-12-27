import { test } from 'vitest';

import { createJinaWebSearchBackend } from '../../src/backends/jina.ts';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const okEnvelope = (data: unknown) => jsonResponse({ code: 200, status: 20000, data, meta: { usage: { tokens: 1 } } });

const errorEnvelope = (httpStatus: number, name: string, message: string, status?: number) => jsonResponse(
  { code: httpStatus, status: status ?? httpStatus * 100, name, message, data: null },
  httpStatus,
);

test('createJinaWebSearchBackend sends bearer auth, X-Max-Tokens, X-Site, and gl', async () => {
  let request: Request | undefined;

  await withMockedFetch(
    incoming => {
      request = incoming;
      return okEnvelope([
        {
          title: 'React',
          url: 'https://react.dev',
          content: 'Official React documentation',
          description: 'React docs',
          publishedTime: 'Fri, 19 Jun 2026 18:46:03 GMT',
        },
      ]);
    },
    async () => {
      const provider = createJinaWebSearchBackend('jina-test');
      const result = await provider.search({
        query: 'React documentation',
        allowedDomains: ['react.dev', 'reactjs.org'],
        blockedDomains: ['example.com'],
        userLocation: { country: 'US' },
      });

      const url = new URL(request!.url);
      assertEquals(url.origin + url.pathname, 'https://s.jina.ai/');
      assertEquals(url.searchParams.get('q'), 'React documentation');
      assertEquals(url.searchParams.get('count'), '10');
      assertEquals(url.searchParams.get('gl'), 'us');
      assertEquals(request?.method, 'GET');
      assertEquals(request?.headers.get('authorization'), 'Bearer jina-test');
      assertEquals(request?.headers.get('accept'), 'application/json');
      assertEquals(request?.headers.get('x-max-tokens'), '500');
      assertEquals(request?.headers.get('x-site'), 'react.dev, reactjs.org');
      assertEquals(result.type, 'ok');
      if (result.type !== 'ok') throw new Error('expected ok');
      assertEquals(result.results[0].url, 'https://react.dev');
      assertEquals(result.results[0].title, 'React');
      assertEquals(result.results[0].snippet, 'React docs');
      assertEquals(result.results[0].publishedAt, 'Fri, 19 Jun 2026 18:46:03 GMT');
      assertEquals(result.results[0].content, [{ type: 'text', text: 'Official React documentation' }]);
    },
  );
});

test('Jina requests only indexed snippets when live access is disabled', async () => {
  let mode: string | null | undefined;
  await withMockedFetch(
    request => {
      mode = request.headers.get('x-respond-with');
      return okEnvelope([{ title: 'React', url: 'https://react.dev', description: 'short snippet' }]);
    },
    async () => {
      const provider = createJinaWebSearchBackend('jina-test');
      const result = await provider.search({ query: 'React', access: 'cached' });
      assertEquals(mode, 'no-content');
      if (result.type !== 'ok') throw new Error('expected ok');
      assertEquals(result.results[0].content, [{ type: 'text', text: 'short snippet' }]);
    },
  );
});

test('createJinaWebSearchBackend clamps maxResults to Jina cap of 20', async () => {
  let request: Request | undefined;
  await withMockedFetch(
    incoming => {
      request = incoming;
      return okEnvelope([]);
    },
    async () => {
      const provider = createJinaWebSearchBackend('jina-test');
      await provider.search({ query: 'React', maxResults: 50 });
      const url = new URL(request!.url);
      assertEquals(url.searchParams.get('count'), '20');
    },
  );
});

test('createJinaWebSearchBackend normalizes AssertionFailureError "no search results" to ok empty', async () => {
  await withMockedFetch(
    () => errorEnvelope(404, 'AssertionFailureError', 'No search results available for query "asdfqwerty"'),
    async () => {
      const provider = createJinaWebSearchBackend('jina-test');
      assertEquals(await provider.search({ query: 'asdfqwerty' }), { type: 'ok', results: [] });
    },
  );
});

test('createJinaWebSearchBackend maps language to hl and supports searchImages via type=images', async () => {
  const capturedUrls: URL[] = [];
  await withMockedFetch(
    incoming => {
      const url = new URL(incoming.url);
      capturedUrls.push(url);
      return okEnvelope([
        {
          title: 'Tokyo Tower',
          url: 'https://travel.example.com/tokyo',
          imageUrl: 'https://img.example.com/tokyo.jpg',
          description: 'Red lattice tower',
        },
      ]);
    },
    async () => {
      const provider = createJinaWebSearchBackend('jina-test');
      const result = await provider.searchImages({
        query: 'Tokyo Tower',
        language: 'zh-Hans-CN',
      });

      assertEquals(capturedUrls.length, 1);
      assertEquals(capturedUrls[0]!.searchParams.get('type'), 'images');
      assertEquals(capturedUrls[0]!.searchParams.get('hl'), 'zh-cn');
      if (result.type !== 'ok') throw new Error('expected ok');
      assertEquals(result.images, [
        {
          imageUrl: 'https://img.example.com/tokyo.jpg',
          sourceUrl: 'https://travel.example.com/tokyo',
          title: 'Tokyo Tower',
          domain: 'travel.example.com',
          description: 'Red lattice tower',
        },
      ]);
    },
  );
});

test('Jina keeps redirect identity and individual HTTP and transport failures in one batch', async () => {
  const captured: Request[] = [];
  await withMockedFetch(
    async incoming => {
      captured.push(incoming);
      const { url } = await incoming.json() as { url: string };
      if (url === 'https://missing.test') return jsonResponse({ message: 'not found' }, 404);
      if (url === 'https://timeout.test') throw new DOMException('timeout', 'AbortError');
      return okEnvelope({ url: `${url}/final`, title: 'Guide', content: url });
    },
    async () => {
      const urls = ['https://a.com', 'https://b.com', 'https://missing.test', 'https://timeout.test'];
      const result = await createJinaWebSearchBackend('jina-test').fetchPage({ urls });
      assertEquals(captured.length, urls.length);
      assertEquals(captured[0].url, 'https://r.jina.ai/');
      assertEquals(captured[0].method, 'POST');
      assertEquals(captured[0].headers.get('authorization'), 'Bearer jina-test');
      assertEquals(captured[0].headers.get('accept'), 'application/json');
      assertEquals(result, {
        type: 'ok',
        pages: urls.slice(0, 2).map(requestedUrl => ({
          requestedUrl, url: `${requestedUrl}/final`, title: 'Guide', content: requestedUrl, truncated: false, fullContentBytes: requestedUrl.length,
        })),
        failures: [
          { url: urls[2], errorCode: 'unavailable', upstreamStatus: 404, message: 'not found' },
          { url: urls[3], errorCode: 'unavailable', message: 'timeout' },
        ],
      });
    },
  );
});

test('Jina fetchPage honors caller-supplied maxBytes above default 10 KiB cap', async () => {
  const longBody = 'y'.repeat(18_000);
  await withMockedFetch(
    () => okEnvelope({ url: 'https://long.example.com', title: 'Long', content: longBody }),
    async () => {
      const provider = createJinaWebSearchBackend('jina-test');
      const result = await provider.fetchPage({ urls: ['https://long.example.com'], maxBytes: 16_000 });
      if (result.type !== 'ok') throw new Error('expected ok');
      assertEquals(result.pages[0]!.content.length, 16_000);
      assertEquals(result.pages[0]!.truncated, true);
      assertEquals(result.pages[0]!.fullContentBytes, 18_000);
    },
  );
});

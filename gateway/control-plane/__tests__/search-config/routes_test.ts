import { test } from 'vitest';

import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

test('/api/search-config PUT persists config and POST /test returns preview', async () => {
  const { adminSession } = await setupAppTest();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'api.tavily.com') {
        return jsonResponse({
          results: [
            {
              title: 'React',
              url: 'https://react.dev',
              content: 'Official docs',
            },
            {
              title: 'React Learn',
              url: 'https://react.dev/learn',
              content: 'Learn React',
            },
            {
              title: 'React API',
              url: 'https://react.dev/reference',
              content: 'React API reference',
            },
            {
              title: 'Extra',
              url: 'https://example.com/extra',
              content: 'should be trimmed',
            },
          ],
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const config = {
        backend: 'tavily',
        tavily: { apiKey: 'tvly-test' },
        microsoftWebIq: { apiKey: 'ms-test' },
        jina: { apiKey: 'jina-test' },
        passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
      };

      const putResponse = await requestApp('/api/search-config', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
        body: JSON.stringify(config),
      });
      assertEquals(putResponse.status, 200);

      const testResponse = await requestApp('/api/search-config/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
        body: JSON.stringify(config),
      });

      const body = await testResponse.json();
      assertEquals(testResponse.status, 200);
      assertEquals(body.ok, true);
      assertEquals(body.query, 'React documentation');
      assertEquals(body.results.length, 3);
    },
  );
});

test('search settings retain distinct upstreams and reject incomplete or duplicate fallbacks', async () => {
  const { adminSession } = await setupAppTest();
  const headers = { 'content-type': 'application/json', 'x-floway-session': adminSession };
  const config = await (await requestApp('/api/search-config', { headers })).json();
  const save = (fallbacks: { upstreamId: string; model: string }[]) => requestApp('/api/search-config', {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      ...config,
      passthroughOpenAiSearch: { enabled: true, upstreamId: 'first', model: 'a', fallbacks },
    }),
  });
  const second = { upstreamId: 'second', model: 'b' };
  assertEquals((await save([second])).status, 200);
  assertEquals((await save([second, second])).status, 400);
  assertEquals((await save([{ upstreamId: ' first ', model: 'b' }])).status, 400);
  assertEquals((await save([{ ...second, model: ' ' }])).status, 400);
  const saved = await (await requestApp('/api/search-config', { headers })).json();
  assertEquals(saved.passthroughOpenAiSearch.fallbacks, [second]);
});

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
      const oldForm = {
        backend: 'tavily',
        tavily: { apiKey: 'tvly-test' },
        microsoftWebIq: { apiKey: 'ms-test' },
        jina: { apiKey: 'jina-test' },
        passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
      };
      const config = { ...oldForm, deepseek: { apiKey: 'deepseek-test' } };
      const put = (input: unknown) => requestApp('/api/search-config', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
        body: JSON.stringify(input),
      });
      assertEquals((await put({ ...config, backend: 'deepseek' })).status, 200);
      const putResponse = await put(oldForm);
      assertEquals(putResponse.status, 200);
      assertEquals(await putResponse.json(), config);

      const testResponse = await requestApp('/api/search-config/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
        body: JSON.stringify(oldForm),
      });

      const body = await testResponse.json();
      assertEquals(testResponse.status, 200);
      assertEquals(body.ok, true);
      assertEquals(body.query, 'React documentation');
      assertEquals(body.results.length, 3);
    },
  );
});

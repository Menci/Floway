import { expect, test } from 'vitest';

import { buildMockUpstreamRecord, mockModelsResponse, requestAppWithWarmModels, setupAppTest } from '../../../test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { jsonResponse, withMockedFetch, assertEquals, assertExists } from '@floway-dev/test-utils';

test('/v1/embeddings forwards request fields and returns upstream JSON response', async () => {
  const { apiKey } = await setupAppTest();
  let forwardedBody:
    | {
      model?: unknown;
      input?: unknown;
      encoding_format?: unknown;
    }
    | undefined;

  await withMockedFetch(
    async request => {
      const url = new URL(request.url);

      if (url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'text-embedding-real', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }]));
      }
      if (url.pathname === '/embeddings') {
        forwardedBody = (await request.json()) as Record<string, unknown>;
        return jsonResponse({
          object: 'list',
          model: 'text-embedding-real',
          data: [{ object: 'embedding', index: 0, embedding: [0.1] }],
          usage: { prompt_tokens: 1, total_tokens: 1 },
        });
      }

      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/embeddings', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey.key,
        },
        body: JSON.stringify({
          model: 'text-embedding-real',
          input: 'hello',
          encoding_format: 'float',
        }),
      });

      assertEquals(response.status, 200);
      await response.json();
    },
  );

  assertExists(forwardedBody);
  assertEquals(forwardedBody.model, 'text-embedding-real');
  assertEquals(forwardedBody.input, 'hello');
  assertEquals(forwardedBody.encoding_format, 'float');
});

// An upstream whose `/models` fetch rejects is treated as temporarily empty:
// the request resolves to 404 model-missing and the upstream's raw HTTP status
// never reaches the client.
test('/v1/embeddings reports a missing model when /models rejects', async () => {
  const { apiKey, repo } = await setupAppTest({ upstream: null });

  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_embed',
    name: 'Embedding Provider',
    sortOrder: 100,
    config: {
      baseUrl: 'https://embed.example.com',
      apiKey: 'sk-embed',
      endpoints: {},
      modelsFetch: { enabled: true },
    },
  }));

  await withMockedFetch(
    request => {
      const url = new URL(request.url);

      if (url.hostname === 'embed.example.com' && url.pathname === '/models') {
        return jsonResponse({ error: { message: 'bad embed key' } }, 403);
      }

      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/embeddings', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey.key,
        },
        body: JSON.stringify({
          model: 'custom-embed-model',
          input: 'hello',
        }),
      });

      assertEquals(response.status, 404);
      expect(await response.json()).toMatchObject({ error: { type: 'invalid_request_error' } });
    },
  );
});

import { gunzipSync } from 'node:zlib';

import { expect, test } from 'vitest';

import { mockModelsResponse, requestAppWithWarmModels, setupAppTest } from '../test-utils/app.ts';
import { jsonResponse, withMockedFetch, assertEquals } from '@floway-dev/test-utils';

// The listing shape follows the client identity, not the path, so a Gemini
// suite addresses the Gemini shape the same way a real SDK does.
const GEMINI_HEADERS = (apiKey: string) => ({ 'x-api-key': apiKey, 'user-agent': 'google-genai-sdk/1.0.0 gl-node/cross' });

test('/v1beta/models lists generation models in Gemini model shape and excludes completions-only and embedding models', async () => {
  const { apiKey } = await setupAppTest();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);

      if (url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([
          {
            id: 'gpt-gemini-list',
            display_name: 'GPT Gemini List',
            kind: 'generation',
            endpoints: { openaiChatCompletions: {} },
            limits: {
              max_prompt_tokens: 12345,
              max_output_tokens: 678,
            },
          },
          {
            id: 'gpt-image-2',
            display_name: 'GPT Image 2',
            kind: 'generation',
            endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
          },
          {
            id: 'gpt-3.5-turbo-instruct',
            kind: 'generation',
            endpoints: { openaiCompletions: {} },
          },
          {
            id: 'embedding-only',
            kind: 'embedding',
            endpoints: { openaiEmbeddings: {} },
          },
        ]));
      }

      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1beta/models', {
        headers: GEMINI_HEADERS(apiKey.key),
      });

      assertEquals(response.status, 200);
      const body = await response.json();
      assertEquals(body.models, [
        {
          name: 'models/gpt-image-2',
          baseModelId: 'gpt-image-2',
          displayName: 'GPT Image 2',
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
          temperature: 1,
          topP: 0.95,
          topK: 40,
        },
        {
          name: 'models/gpt-gemini-list',
          baseModelId: 'gpt-gemini-list',
          displayName: 'GPT Gemini List',
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'],
          inputTokenLimit: 12345,
          outputTokenLimit: 678,
          temperature: 1,
          topP: 0.95,
          topK: 40,
        },
      ]);
    },
  );
});

test('/v1beta/models/:modelId returns one Gemini model or Google RPC 404', async () => {
  const { apiKey } = await setupAppTest();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);

      if (url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'gpt-gemini-get', endpoints: { anthropicMessages: {} } }]));
      }

      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const found = await requestAppWithWarmModels('/v1beta/models/gpt-gemini-get', {
        headers: GEMINI_HEADERS(apiKey.key),
      });
      assertEquals(found.status, 200);
      const model = await found.json();
      assertEquals(model.name, 'models/gpt-gemini-get');
      assertEquals(model.supportedGenerationMethods, ['generateContent', 'streamGenerateContent', 'countTokens']);

      const missing = await requestAppWithWarmModels('/v1beta/models/missing-model', {
        headers: GEMINI_HEADERS(apiKey.key),
      });
      assertEquals(missing.status, 404);
      expect(await missing.json()).toMatchObject({ error: { code: 404, status: 'NOT_FOUND' } });
    },
  );
});

test('Gemini clients are recognized through x-goog-api-client and the legacy user-agent label', async () => {
  const { apiKey } = await setupAppTest();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'mock-upstream.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const identities: ReadonlyArray<Record<string, string>> = [
        { 'user-agent': 'genai-py/0.8.5 gl-python/3.12.0' },
        { 'x-goog-api-client': 'genai-js/0.24.1' },
      ];
      for (const identity of identities) {
        const response = await requestAppWithWarmModels('/v1/models', { headers: { 'x-api-key': apiKey.key, ...identity } });
        assertEquals(response.status, 200);
        const body = await response.json() as { models?: unknown };
        assertEquals(Array.isArray(body.models), true);
      }
    },
  );
});

test('/v1beta/models compresses Gemini catalog responses when Accept-Encoding allows gzip', async () => {
  const { apiKey } = await setupAppTest();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'mock-upstream.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'gemini-2.5-pro' }]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1beta/models', {
        headers: { ...GEMINI_HEADERS(apiKey.key), 'accept-encoding': 'gzip' },
      });
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('content-encoding'), 'gzip');
      expect(response.headers.get('vary')).toContain('Accept-Encoding');
      const decoded = JSON.parse(gunzipSync(new Uint8Array(await response.arrayBuffer())).toString('utf8')) as {
        models: Array<{ name: string }>;
      };
      expect(decoded.models.map(model => model.name)).toContain('models/gemini-2.5-pro');
    },
  );
});

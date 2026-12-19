import { test } from 'vitest';

import { buildMockUpstreamRecord, mockModelsResponse, requestApp, requestAppWithWarmModels, setupAppTest } from '../test-utils/app.ts';
import type { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { assertEquals, assertExists, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/wEAAAAASUVORK5CYII=';

const saveManualImageUpstream = async (repo: InMemoryRepo): Promise<void> => {
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'mock-image',
    name: 'mock-images',
    sortOrder: 1,
    config: {
      baseUrl: 'https://images-upstream.example.com',
      apiKey: 'img-key',
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'gpt-image-2',
      kind: 'generation',
      endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
    }],
  });
};

test('Codex image routes expose and serve image generation models', async () => {
  const { apiKey } = await setupAppTest();
  let observedBody: Record<string, unknown> | undefined;

  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([
          { id: 'gpt-5.6-sol', endpoints: { openaiResponses: {} } },
          { id: 'gpt-image-2', kind: 'generation', endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} } },
        ]));
      }
      if (url.pathname === '/images/generations') {
        observedBody = await request.json() as Record<string, unknown>;
        return jsonResponse({ created: 1, data: [{ b64_json: 'aGk=' }], background: 'opaque', quality: 'low', size: '1254x1254' });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const publicModels = await requestAppWithWarmModels('/v1/models', {
        headers: { authorization: `Bearer ${apiKey.key}` },
      });
      assertEquals(publicModels.status, 200);
      const publicCatalog = await publicModels.json() as { data: { id: string }[] };
      assertEquals(publicCatalog.data.some(model => model.id === 'gpt-image-2'), true);

      const response = await requestApp('/azure-api.codex/images/generations', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-image-2', prompt: 'an orange circle', quality: 'low' }),
      });
      assertEquals(response.status, 200);
      assertEquals(await response.json(), { created: 1, data: [{ b64_json: 'aGk=' }], background: 'opaque', quality: 'low', size: '1254x1254' });
    },
  );

  assertEquals(observedBody, { model: 'gpt-image-2', prompt: 'an orange circle', quality: 'low' });
});

test('Codex inline data URL edits egress as multipart uploads', async () => {
  const { apiKey, repo } = await setupAppTest({ upstream: null });
  await saveManualImageUpstream(repo);
  let observedForm: FormData | undefined;

  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.hostname === 'images-upstream.example.com' && url.pathname === '/images/edits') {
        observedForm = await request.formData();
        return jsonResponse({ data: [{ b64_json: 'ZWRpdA==' }] });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/azure-api.codex/images/edits', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-image-2',
          prompt: 'add a red hat',
          images: [{ image_url: `data:image/png;base64,${PNG_B64}` }],
        }),
      });
      assertEquals(response.status, 200);
    },
  );

  assertExists(observedForm);
  const image = observedForm.get('image');
  assertEquals(image instanceof File, true);
  assertEquals((image as File).type, 'image/png');
});

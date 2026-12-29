import { test, vi } from 'vitest';

import { buildMockUpstreamRecord, flushAsyncWork, mockModelsResponse, requestAppWithWarmModels, setupAppTest } from '../../../test-utils/app.ts';
import { saveUpstreamForTest, tokenCountsFromUsage } from '@floway-dev/gateway-repo/testing';
import { encodeBase64 } from '@floway-dev/json-shared';
import { getFileStore } from '@floway-dev/platform';
import { jsonResponse, withMockedFetch, assertEquals, assertExists } from '@floway-dev/test-utils';

test('/v1/images/generations rejects model on upstream without /images/generations capability', async () => {
  const { apiKey, repo } = await setupAppTest({ upstream: null });

  // Chat-only upstream: its /models response advertises gpt-4o without image
  // output or image endpoints, so the resolver sees the model but drops it at
  // the supports check — distinguishing unsupported from unknown-id.
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_chat_only',
    name: 'Chat Only Provider',
    sortOrder: 100,
    config: {
      baseUrl: 'https://chat.example.com',
      apiKey: 'sk-chat',
      endpoints: { openaiChatCompletions: {} },
      modelsFetch: { enabled: true },
    },
  }));

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'chat.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'gpt-4o', kind: 'generation', endpoints: { openaiChatCompletions: {} } }]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'gpt-4o', prompt: 'hi' }),
      });
      assertEquals(response.status, 400);
    },
  );
});

test('/v1/images/generations forwards a JSON request through an upstream and records usage', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_images',
    name: 'Image Provider',
    sortOrder: 100,
    config: {
      baseUrl: 'https://images.example.com',
      apiKey: 'sk-images',
      endpoints: {},
      modelsFetch: { enabled: true },
    },
  }));

  let forwarded: Record<string, unknown> | undefined;
  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.hostname === 'mock-upstream.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'chat-only', endpoints: { openaiChatCompletions: {} } }]));
      }
      if (url.hostname === 'images.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'gpt-image-2', kind: 'generation', endpoints: { openaiImagesGenerations: {} } }]));
      }
      if (url.hostname === 'images.example.com' && url.pathname === '/images/generations') {
        forwarded = await request.json() as Record<string, unknown>;
        return jsonResponse({ data: [{ b64_json: 'aGVsbG8=' }], usage: { input_tokens: 10, output_tokens: 50 } });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'gpt-image-2', prompt: 'a shiba in space' }),
      });
      assertEquals(response.status, 200);
      const body = await response.json() as { data: { b64_json: string }[] };
      assertEquals(body.data[0].b64_json, 'aGVsbG8=');
      await flushAsyncWork();
    },
  );
  assertExists(forwarded);
  assertEquals(forwarded.model, 'gpt-image-2');
  assertEquals(forwarded.prompt, 'a shiba in space');
  const usageRows = await repo.usage.listAll();
  assertEquals(usageRows.some(row => row.model === 'gpt-image-2' && tokenCountsFromUsage(row).input === 10 && tokenCountsFromUsage(row).output === 50), true);
});

test('/v1/images/edits forwards a multipart request through a manual image model and records usage', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_image_edits',
    name: 'Image Edits Provider',
    sortOrder: 1,
    config: {
      baseUrl: 'https://images-edits.example.com',
      apiKey: 'sk-edits',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'gpt-image-2',
      kind: 'generation',
      endpoints: { openaiImagesEdits: {} },
    }],
  });

  let observedForm: FormData | undefined;
  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.hostname === 'mock-upstream.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'chat-only', endpoints: { openaiChatCompletions: {} } }]));
      }
      if (url.hostname === 'images-edits.example.com' && url.pathname === '/images/edits') {
        observedForm = await request.formData();
        return jsonResponse({ data: [{ b64_json: 'aGk=' }], usage: { input_tokens: 7, output_tokens: 11 } });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const form = new FormData();
      form.append('model', 'gpt-image-2');
      form.append('prompt', 'replace sky with aurora');
      form.append('image', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'photo.png');
      const response = await requestAppWithWarmModels('/v1/images/edits', {
        method: 'POST',
        headers: { 'x-api-key': apiKey.key },
        body: form,
      });
      assertEquals(response.status, 200);
      const body = await response.json() as { data: { b64_json: string }[] };
      assertEquals(body.data[0].b64_json, 'aGk=');
      await flushAsyncWork();
    },
  );
  assertEquals(observedForm?.get('model'), 'gpt-image-2');
  const usageRows = await repo.usage.listAll();
  assertEquals(usageRows.some(row => row.model === 'gpt-image-2' && tokenCountsFromUsage(row).input === 7 && tokenCountsFromUsage(row).output === 11), true);
});

test('/v1/images/edits accepts a large JSON request with offloaded LazyText image_url and streams it verbatim to upstream', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.siteSettings.save({ siteName: null, offloadLargeRequestFields: true });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_image_edits_json',
    name: 'Image Edits JSON Provider',
    sortOrder: 1,
    config: {
      baseUrl: 'https://images-edits-json.example.com',
      apiKey: 'sk-edits-json',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'gpt-image-2',
      kind: 'generation',
      endpoints: { openaiImagesEdits: {} },
    }],
  });

  const rawPng = new Uint8Array(3_200_000);
  rawPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 8; i < rawPng.byteLength; i++) rawPng[i] = (i * 31) & 0xff;
  const dataUrl = `data:image/png;base64,${encodeBase64(rawPng)}`;

  let forwardedBytes: Uint8Array | undefined;
  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.hostname === 'mock-upstream.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'chat-only', endpoints: { openaiChatCompletions: {} } }]));
      }
      if (url.hostname === 'images-edits-json.example.com' && url.pathname === '/images/edits') {
        const form = await request.formData();
        const file = form.get('image');
        if (!(file instanceof File)) throw new Error('expected uploaded image file');
        forwardedBytes = new Uint8Array(await file.arrayBuffer());
        return jsonResponse({ data: [{ b64_json: 'b2s=' }], usage: { input_tokens: 9, output_tokens: 12 } });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const body = JSON.stringify({
        model: 'gpt-image-2',
        prompt: 'color grade',
        images: [{ image_url: dataUrl }],
      });
      const response = await requestAppWithWarmModels('/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body,
      });
      assertEquals(response.status, 200);
      await flushAsyncWork();
    },
  );
  assertEquals(forwardedBytes, rawPng);
});

test('/v1/images/edits offloads >= 4 MiB multipart images and mask into one pack and streams them to upstream', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.siteSettings.save({ siteName: null, offloadLargeRequestFields: true });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_image_edits_mp',
    name: 'Image Edits Multipart Provider',
    sortOrder: 1,
    config: {
      baseUrl: 'https://images-edits-mp.example.com',
      apiKey: 'sk-edits-mp',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'gpt-image-2',
      kind: 'generation',
      endpoints: { openaiImagesEdits: {} },
    }],
  });

  const fileStore = getFileStore();
  const putStreamSpy = vi.spyOn(fileStore, 'putStream');
  const getSpy = vi.spyOn(fileStore, 'get');
  const deleteKeysSpy = vi.spyOn(fileStore, 'deleteKeys');

  const makePng = (size: number, seed: number): Uint8Array => {
    const out = new Uint8Array(size);
    out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (let i = 8; i < out.byteLength; i += 1) out[i] = (i * seed + 5) & 0xff;
    return out;
  };
  const img1 = makePng(2_200_000, 17);
  const img2 = makePng(2_200_000, 29);
  const mask = makePng(200_000, 41);

  const form = new FormData();
  form.append('model', 'gpt-image-2');
  form.append('prompt', 'blend both photos');
  form.append('image[]', new Blob([img1 as Uint8Array<ArrayBuffer>], { type: 'image/png' }), 'a.png');
  form.append('image[]', new Blob([img2 as Uint8Array<ArrayBuffer>], { type: 'image/png' }), 'b.png');
  form.append('mask', new Blob([mask as Uint8Array<ArrayBuffer>], { type: 'image/png' }), 'mask.png');

  let forwardedImages: Uint8Array[] = [];
  let forwardedMask: Uint8Array | undefined;
  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.hostname === 'mock-upstream.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'chat-only', endpoints: { openaiChatCompletions: {} } }]));
      }
      if (url.hostname === 'images-edits-mp.example.com' && url.pathname === '/images/edits') {
        const upForm = await request.formData();
        forwardedImages = [];
        for (const item of upForm.getAll('image[]')) {
          if (!(item instanceof File)) throw new Error('expected File in image[]');
          forwardedImages.push(new Uint8Array(await item.arrayBuffer()));
        }
        const upMask = upForm.get('mask');
        if (!(upMask instanceof File)) throw new Error('expected mask File');
        forwardedMask = new Uint8Array(await upMask.arrayBuffer());
        return jsonResponse({ data: [{ b64_json: 'b2s=' }], usage: { input_tokens: 15, output_tokens: 20 } });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/images/edits', {
        method: 'POST',
        headers: { 'x-api-key': apiKey.key },
        body: form,
      });
      assertEquals(response.status, 200);
      await flushAsyncWork();
    },
  );

  assertEquals(forwardedImages, [img1, img2]);
  assertEquals(forwardedMask, mask);
  assertEquals(putStreamSpy.mock.calls.length, 1);
  assertEquals(getSpy.mock.calls.length, 0);
  assertEquals(deleteKeysSpy.mock.calls.length, 1);
});

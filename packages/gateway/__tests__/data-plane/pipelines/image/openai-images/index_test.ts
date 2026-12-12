import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../../src/data-plane/hosts/http.ts';
import {
  openaiImagesEditsEntry,
  openaiImagesEditsSubRequestEntry,
} from '../../../../../src/data-plane/pipelines/image/openai-images/edits/index.ts';
import {
  openaiImagesGenerationsEntry,
  openaiImagesGenerationsSubRequestEntry,
} from '../../../../../src/data-plane/pipelines/image/openai-images/generations/index.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import { initBackgroundSchedulerResolver } from '../../../../../src/runtime/background.ts';
import { initGatewayRuntimeBindingsResolver } from '../../../../../src/runtime/bindings.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import { tokenCountsFromUsage } from '../../../../repo/usage-metrics.ts';
import { trackBackground } from '../../../../test-utils/background-tracker.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { createHostScope } from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import type { OpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import {
  operationOk,
  type UpstreamModel,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const makeUpstreamRecord = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Image ${id}`,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {},
  state: null,
});

const seedImageModel = async (
  env: ReturnType<typeof createTestPipelineEnv>,
  model: UpstreamModel,
  upstreamId = 'up_images',
): Promise<void> => {
  await saveUpstreamForTest(env.repo.upstreams, makeUpstreamRecord(upstreamId));
  const stored = (await env.repo.upstreams.getById(upstreamId))!;
  await env.repo.upstreams.publishModelsRefresh({
    id: upstreamId,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: [{ source: 'manual', model }],
  });
};

const mountImagesApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  bg: Promise<unknown>[],
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    c.set('clientSettings', env.services.auth.clientSettings);
    await next();
  });
  app.post('/v1/images/generations', c => servePipelineHttp(c, openaiImagesGenerationsEntry));
  app.post('/v1/images/edits', c => servePipelineHttp(c, openaiImagesEditsEntry));
  return app;
};

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('pipelines/image/openai-images', () => {
  it('handles HTTP generations and sub-request generations with modality token billing', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedImageModel(env, makeTestUpstreamModel({
      id: 'gpt-image-2',
      upstreamModelId: 'gpt-image-2',
      kind: 'image',
      endpoints: { openaiImagesGenerations: {} },
    }));

    const seenPayloads: Record<string, unknown>[] = [];
    const app = mountImagesApp(env, bg);

    await withUpstreamHandlers({
      custom: {
        openaiImagesGenerations: async ({ payload }) => {
          seenPayloads.push(payload);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              {
                created: 1_700_000_000,
                data: [{ b64_json: 'aGVsbG8=' }],
                usage: {
                  input_tokens: 15,
                  input_tokens_details: { text_tokens: 5, image_tokens: 10 },
                  output_tokens: 40,
                  output_tokens_details: { image_tokens: 40 },
                },
              },
            ),
          };
        },
      },
    }, async () => {
      const res = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-image-2', prompt: 'shiba in space' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ data: [{ b64_json: 'aGVsbG8=' }] });
      expect(seenPayloads[0]).toEqual({ prompt: 'shiba in space' });
      await Promise.all(bg);

      const [httpUsage] = await env.repo.usage.listAll();
      expect(tokenCountsFromUsage(httpUsage!)).toMatchObject({
        input: 5,
        input_image: 10,
        output_image: 40,
      });
      const [perf] = await env.repo.performance.listAll();
      expect(perf).toMatchObject({ operation: 'image_generation', requests: 1, errorsNoOutput: 0 });

      // Sub-request entry invoked via host.run with subRequestServices omits parent dump.
      const subBg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { subBg.push(p); } });
      const call = host.run(openaiImagesGenerationsSubRequestEntry, {
        'inbound.http.headers': [],
        modelId: 'gpt-image-2',
        payload: { prompt: 'sub-request prompt' },
      }, env.services.subRequestServices());
      const subRes = await call;
      host.cancel(call);
      host.close();
      await Promise.all(subBg);

      expect(subRes.response).toMatchObject({
        ok: true,
        value: {
          head: { status: 200 },
          body: { data: [{ b64_json: 'aGVsbG8=' }] },
        },
      });
      expect((await env.repo.usage.listAll())[0]!.requests).toBe(2);
    });
  });

  it('parses JSON edits (inline data URL vs reference) and multipart edits into byte-valued UploadedFile values', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedImageModel(env, makeTestUpstreamModel({
      id: 'gpt-image-edit',
      upstreamModelId: 'gpt-image-edit',
      kind: 'image',
      endpoints: { openaiImagesEdits: {} },
    }));

    const seenEdits: OpenAIImagesEditsRequest[] = [];
    const app = mountImagesApp(env, bg);

    await withUpstreamHandlers({
      custom: {
        openaiImagesEdits: async ({ payload }) => {
          seenEdits.push(payload);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              {
                created: 1_700_000_000,
                data: [{ b64_json: 'aGk=' }],
                usage: { input_tokens: 7, output_tokens: 11 },
              },
            ),
          };
        },
      },
    }, async () => {
      // 1. JSON mode with inline data URL + external reference + file_id mask.
      const jsonRes = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-image-edit',
          prompt: 'add aurora',
          images: [
            { image_url: 'data:image/png;base64,AQID' },
            { image_url: 'https://example.com/photo.png' },
          ],
          mask: { file_id: 'file_mask_1' },
        }),
      });
      expect(jsonRes.status).toBe(200);
      expect(seenEdits[0]).toEqual({
        images: [
          { type: 'inline', reference: { image_url: 'data:image/png;base64,AQID' } },
          { type: 'reference', reference: { image_url: 'https://example.com/photo.png' } },
        ],
        mask: { type: 'reference', reference: { file_id: 'file_mask_1' } },
        parameters: { prompt: 'add aurora' },
      });

      // 2. Multipart mode converts every uploaded File into plain byte-valued UploadedFile (zero Blob/File).
      const form = new FormData();
      form.append('model', 'gpt-image-edit');
      form.append('prompt', 'replace sky');
      form.append('image', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'photo.png');
      form.append('mask', new Blob([new Uint8Array([9, 8])], { type: 'image/png' }), 'mask.png');

      const multipartRes = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        body: form,
      });
      expect(multipartRes.status).toBe(200);

      const multipartPayload = seenEdits[1]!;
      expect(multipartPayload.parameters).toEqual({ prompt: 'replace sky' });
      expect(multipartPayload.images).toHaveLength(1);
      const uploadedImg = multipartPayload.images[0]!;
      expect(uploadedImg.type).toBe('upload');
      if (uploadedImg.type === 'upload') {
        expect(uploadedImg.file.name).toBe('photo.png');
        expect(uploadedImg.file.mediaType).toBe('image/png');
        expect(uploadedImg.file.bytes).toBeInstanceOf(Uint8Array);
        expect(uploadedImg.file.bytes).not.toBeInstanceOf(Blob);
        expect(Array.from(uploadedImg.file.bytes)).toEqual([1, 2, 3]);
      }
      expect(multipartPayload.mask?.type).toBe('upload');
      if (multipartPayload.mask?.type === 'upload') {
        expect(multipartPayload.mask.file.name).toBe('mask.png');
        expect(Array.from(multipartPayload.mask.file.bytes)).toEqual([9, 8]);
      }

      // 3. Invalid content-type & invalid source validation return 400.
      const badType = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'hello',
      });
      expect(badType.status).toBe(400);
      expect(await badType.json()).toMatchObject({ error: { type: 'invalid_request_error' } });

      // 4. Sub-request edits entry invoked directly via host.run.
      const subBg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { subBg.push(p); } });
      const call = host.run(openaiImagesEditsSubRequestEntry, {
        'inbound.http.headers': [],
        modelId: 'gpt-image-edit',
        payload: {
          images: [{ type: 'upload', file: { name: 'in.png', mediaType: 'image/png', bytes: new Uint8Array([4, 5]) } }],
          parameters: { prompt: 'sub-edit' },
        },
      }, env.services.subRequestServices());
      const subRes = await call;
      host.cancel(call);
      host.close();

      await Promise.all([...bg, ...subBg]);
      expect(subRes.response.ok).toBe(true);
      const [perf] = await env.repo.performance.listAll();
      expect(perf).toMatchObject({ operation: 'image_edit', requests: 3, errorsNoOutput: 0 });
    });

    // 5. Unhandled local panic returns HTTP 500 with the OpenAI internal error envelope.
    const panicRes = await withUpstreamHandlers({
      custom: {
        openaiImagesEdits: async () => {
          throw new Error('images edit panic');
        },
      },
    }, () => app.request('http://localhost/v1/images/edits', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-image-edit',
        prompt: 'boom',
        images: [{ image_url: 'data:image/png;base64,AQID' }],
      }),
    }));
    expect(panicRes.status).toBe(500);
    expect(await panicRes.json()).toMatchObject({
      error: {
        type: 'internal_error',
        message: 'images edit panic',
        provider_specific_fields: {
          name: 'Error',
        },
      },
    });
    await Promise.all(bg);
  });
});

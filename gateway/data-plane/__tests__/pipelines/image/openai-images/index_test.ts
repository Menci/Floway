import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../src/hosts/http.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { saveUpstreamForTest, tokenCountsFromUsage } from '@floway-dev/gateway-repo/testing';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import { initBackgroundSchedulerResolver, initGatewayRuntimeBindingsResolver } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import { encodeBase64, type TextValue } from '@floway-dev/json-shared';
import {
  createHostScope,
  createStream,
  err,
  ok,
  type Result,
} from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import { isLazyUploadedFile } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import {
  operationOk,
  type OperationStreamError,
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
  optionOverrides: {},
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
  const { openaiImagesGenerations: generations, openaiImagesEdits: edits } = getCompiledDataPlane().httpRoutes;
  app.post('/v1/images/generations', c => servePipelineHttp(c, generations));
  app.post('/v1/images/edits', c => servePipelineHttp(c, edits));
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
      kind: 'generation',
      endpoints: { openaiImagesGenerations: {} },
    }));

    const seenPayloads: Record<string, unknown>[] = [];
    const app = mountImagesApp(env, bg);

    await withUpstreamHandlers({
      custom: {
        openaiImagesGenerations: async ({ payload }) => {
          seenPayloads.push(payload);
          return {
            'outbound.dialStartedAt': performance.now(),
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
      const call = host.run(getCompiledDataPlane().subRequests.openaiImagesGenerations, {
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
      kind: 'generation',
      endpoints: { openaiImagesEdits: {} },
    }));

    const seenEdits: OpenAIImagesEditsRequest[] = [];
    const app = mountImagesApp(env, bg);

    await withUpstreamHandlers({
      custom: {
        openaiImagesEdits: async ({ payload }) => {
          seenEdits.push(payload);
          return {
            'outbound.dialStartedAt': performance.now(),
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
      if (uploadedImg.type === 'upload' && !isLazyUploadedFile(uploadedImg.file)) {
        expect(uploadedImg.file.name).toBe('photo.png');
        expect(uploadedImg.file.mediaType).toBe('image/png');
        expect(uploadedImg.file.bytes).toBeInstanceOf(Uint8Array);
        expect(uploadedImg.file.bytes).not.toBeInstanceOf(Blob);
        expect(Array.from(uploadedImg.file.bytes)).toEqual([1, 2, 3]);
      } else {
        throw new Error('expected eager uploaded image');
      }
      expect(multipartPayload.mask?.type).toBe('upload');
      if (multipartPayload.mask?.type === 'upload' && !isLazyUploadedFile(multipartPayload.mask.file)) {
        expect(multipartPayload.mask.file.name).toBe('mask.png');
        expect(Array.from(multipartPayload.mask.file.bytes)).toEqual([9, 8]);
      } else {
        throw new Error('expected eager uploaded mask');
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
      const call = host.run(getCompiledDataPlane().subRequests.openaiImagesEdits, {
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

  it('translates OpenAI Images generations (scalar, SSE, sub-request, and errors) to Gemini image-output chat targets', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const pngB64 = encodeBase64(pngBytes);

    await saveUpstreamForTest(env.repo.upstreams, makeUpstreamRecord('up_gemini'));
    const stored = (await env.repo.upstreams.getById('up_gemini'))!;
    await env.repo.upstreams.publishModelsRefresh({
      id: 'up_gemini',
      version: stored.version,
      revision: MODEL_CATALOG_REVISION,
      fetchedAt: Date.now(),
      models: [
        {
          source: 'manual',
          model: makeTestUpstreamModel({
            id: 'gemini-3.1-flash-image',
            upstreamModelId: 'gemini-3.1-flash-image',
            kind: 'generation',
            generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
            endpoints: { geminiGenerateContent: {} },
          }),
        },
        {
          source: 'manual',
          model: makeTestUpstreamModel({
            id: 'gemini-2.5-flash',
            upstreamModelId: 'gemini-2.5-flash',
            kind: 'generation',
            generation: { modalities: { input: ['text', 'image'], output: ['text'] } },
            endpoints: { geminiGenerateContent: {} },
          }),
        },
      ],
    });

    const app = mountImagesApp(env, bg);
    const seenPayloads: GeminiGenerateContentPayload<TextValue>[] = [];
    let mode: 'ok' | 'transparent-400' | 'safety-refusal' | 'text-refusal' | 'in-band-429' = 'ok';

    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (req, scope) => {
          seenPayloads.push(req.payload);
          if (mode === 'transparent-400') {
            return {
              'outbound.dialStartedAt': performance.now(),
              response: err({
                kind: 'protocol',
                head: { status: 400, headers: [['content-type', 'application/json']] },
                error: {
                  error: {
                    code: 400,
                    status: 'INVALID_ARGUMENT',
                    message: 'Transparent image generation is not supported by this model.',
                  },
                },
              }),
            };
          }
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            if (mode === 'safety-refusal') {
              yield ok({
                candidates: [{
                  index: 0,
                  content: { role: 'model', parts: [{ text: 'Cannot render that prompt.' }] },
                  finishReason: 'SAFETY',
                }],
              });
              return;
            }
            if (mode === 'text-refusal') {
              yield ok({
                candidates: [{
                  index: 0,
                  content: { role: 'model', parts: [{ text: 'Try describing a different scene.' }] },
                  finishReason: 'STOP',
                }],
              });
              return;
            }
            if (mode === 'in-band-429') {
              yield ok({
                error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
              });
              return;
            }
            yield ok({
              candidates: [{
                index: 0,
                content: {
                  role: 'model',
                  parts: [{ inlineData: { mimeType: 'image/jpeg', data: pngB64 }, thoughtSignature: 'sig_img' }],
                },
                finishReason: 'STOP',
              }],
              usageMetadata: {
                promptTokenCount: 12,
                candidatesTokenCount: 747,
                totalTokenCount: 759,
                promptTokensDetails: [{ modality: 'TEXT', tokenCount: 12 }],
                candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 747 }],
              },
            });
          })());
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
          };
        },
      },
    }, async () => {
      // 1. Scalar generation: passthrough output_format/output_compression/background, aspectRatio mapped, JSON content-type.
      const scalarRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.1-flash-image',
          prompt: 'A brass astrolabe',
          size: '1536x1024',
          background: 'opaque',
          output_format: 'jpeg',
          output_compression: 85,
        }),
      });
      expect(scalarRes.status).toBe(200);
      expect(scalarRes.headers.get('content-type')).toContain('application/json');
      expect(await scalarRes.json()).toMatchObject({
        data: [{ b64_json: pngB64 }],
        output_format: 'jpeg',
        background: 'opaque',
        size: '1536x1024',
        usage: {
          input_tokens: 12,
          output_tokens: 747,
          total_tokens: 759,
          input_tokens_details: { text_tokens: 12, image_tokens: 0 },
          output_tokens_details: { text_tokens: 0, image_tokens: 747 },
        },
      });
      expect(seenPayloads[0]).toEqual({
        contents: [{ role: 'user', parts: [{ text: 'A brass astrolabe' }] }],
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: {
            aspectRatio: '3:2',
            background: 'OPAQUE',
            imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 85 },
          },
        },
      });

      // 2. Streaming generation emits a single image_generation.completed SSE event.
      const streamRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.1-flash-image',
          prompt: 'A ceramic lantern',
          stream: true,
        }),
      });
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get('content-type')).toContain('text/event-stream');
      const sseText = await streamRes.text();
      expect(sseText).toContain('event: image_generation.completed\n');
      expect(sseText).toContain(`"b64_json":"${pngB64}"`);

      // 3. Rejects text-only chat model, n > 1, and response_format: 'url' with 400.
      const textOnlyRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-2.5-flash', prompt: 'A tree' }),
      });
      expect(textOnlyRes.status).toBe(400);
      expect(await textOnlyRes.json()).toMatchObject({ error: { code: 'model_not_supported' } });

      const multiNRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-3.1-flash-image', prompt: 'A tree', n: 2 }),
      });
      expect(multiNRes.status).toBe(400);
      expect(await multiNRes.json()).toMatchObject({ error: { type: 'invalid_request_error', param: 'n' } });

      const urlFmtRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-3.1-flash-image', prompt: 'A tree', response_format: 'url' }),
      });
      expect(urlFmtRes.status).toBe(400);
      expect(await urlFmtRes.json()).toMatchObject({ error: { type: 'invalid_request_error', param: 'response_format' } });

      // 4. Passthrough background: 'transparent' surfaces Gemini's model-level 400 verbatim in OpenAI envelope + dump.
      mode = 'transparent-400';
      const transparentRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.1-flash-image',
          prompt: 'A green dot',
          background: 'transparent',
        }),
      });
      expect(transparentRes.status).toBe(400);
      expect(await transparentRes.json()).toMatchObject({
        error: {
          type: 'invalid_request_error',
          message: 'Transparent image generation is not supported by this model.',
        },
      });

      // 5. Safety refusal maps to 400 content_policy_violation; plain-text refusal maps to 502 server_error;
      // in-band Gemini RPC error preserves its HTTP status (429).
      mode = 'safety-refusal';
      const safetyRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-3.1-flash-image', prompt: 'blocked' }),
      });
      expect(safetyRes.status).toBe(400);
      expect(await safetyRes.json()).toMatchObject({
        error: { type: 'invalid_request_error', code: 'content_policy_violation' },
      });

      mode = 'text-refusal';
      const refusalRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-3.1-flash-image', prompt: 'no image' }),
      });
      expect(refusalRes.status).toBe(502);
      expect(await refusalRes.json()).toMatchObject({ error: { type: 'server_error' } });

      mode = 'in-band-429';
      const inBand429Res = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-3.1-flash-image', prompt: 'quota' }),
      });
      expect(inBand429Res.status).toBe(429);
      expect(await inBand429Res.json()).toMatchObject({
        error: { type: 'rate_limit_error', message: 'Quota exceeded' },
      });

      // 6. Sub-request pipeline (used by Responses image_generation hosted tool) routes to Gemini image model.
      mode = 'ok';
      const subBg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { subBg.push(p); } });
      const call = host.run(getCompiledDataPlane().subRequests.openaiImagesGenerations, {
        'inbound.http.headers': [],
        modelId: 'gemini-3.1-flash-image',
        payload: { prompt: 'Responses tool prompt' },
      }, env.services.subRequestServices());
      const subRes = await call;
      host.cancel(call);
      host.close();
      await Promise.all([...bg, ...subBg]);

      expect(subRes.response).toMatchObject({
        ok: true,
        value: {
          head: { status: 200 },
          body: { data: [{ b64_json: pngB64 }] },
        },
      });

      const [usage] = await env.repo.usage.listAll();
      expect(tokenCountsFromUsage(usage!)).toMatchObject({
        input: 36,
        output_image: 2241,
      });
      const [perf] = await env.repo.performance.listAll();
      expect(perf).toMatchObject({ operation: 'image_generation', requests: 7 });
      const translatedOkDump = env.dumpStubs.stored.find(
        item => item.record.meta.targetApi === 'geminiGenerateContent' && item.record.response.status === 200,
      );
      expect(translatedOkDump?.record.response.upstream?.body.type).toBe('stream');
      if (translatedOkDump?.record.response.upstream?.body.type === 'stream') {
        expect(translatedOkDump.record.response.upstream.body.events.at(-1)?.frame.type).toBe('done');
      }
      expect(env.dumpStubs.stored.some(item => item.record.response.upstream?.status === 400)).toBe(true);
    });
  });

  it('translates OpenAI Images edits (upload, inline, external URL, SSE, mask/file_id rejection) and fails over mixed generation alias to Gemini', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const pngB64 = encodeBase64(pngBytes);
    const env = createTestPipelineEnv({
      externalResourceFetcher: async url => {
        if (url.href === 'https://cdn.example.com/input.png') {
          return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const bg: Promise<unknown>[] = [];

    await seedImageModel(env, makeTestUpstreamModel({
      id: 'gpt-image-2',
      upstreamModelId: 'gpt-image-2',
      kind: 'generation',
      endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
    }), 'up_openai_img');
    await seedImageModel(env, makeTestUpstreamModel({
      id: 'gemini-3.1-flash-image',
      upstreamModelId: 'gemini-3.1-flash-image',
      kind: 'generation',
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
      endpoints: { geminiGenerateContent: {} },
    }), 'up_gemini_img');

    await env.repo.modelAliases.insert({
      id: 'alias_mixed_img',
      name: 'mixed-image-alias',
      kind: 'generation',
      selection: 'first-available',
      displayName: null,
      visibleInModelsList: true,
      targets: [
        { target_model_id: 'gpt-image-2', rules: {} },
        { target_model_id: 'gemini-3.1-flash-image', rules: {} },
      ],
      announcedMetadata: null,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const app = mountImagesApp(env, bg);
    const seenEdits: GeminiGenerateContentPayload<TextValue>[] = [];
    const dialed: string[] = [];

    await withUpstreamHandlers({
      custom: {
        openaiImagesGenerations: async () => {
          dialed.push('openaiImagesGenerations');
          return {
            'outbound.dialStartedAt': performance.now(),
            response: err({
              kind: 'raw',
              head: { status: 503, headers: [] },
              body: { kind: 'text', text: 'overloaded' },
            }),
          };
        },
        geminiGenerateContent: async (req, scope) => {
          dialed.push('geminiGenerateContent');
          seenEdits.push(req.payload);
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              candidates: [{
                index: 0,
                content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: pngB64 } }] },
                finishReason: 'STOP',
              }],
              usageMetadata: {
                promptTokenCount: 1131,
                candidatesTokenCount: 747,
                totalTokenCount: 1878,
                promptTokensDetails: [
                  { modality: 'TEXT', tokenCount: 11 },
                  { modality: 'IMAGE', tokenCount: 1120 },
                ],
                candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 747 }],
              },
            });
          })());
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
          };
        },
      },
    }, async () => {
      // 1. JSON edit with inline data URL + external HTTP URL reference.
      const jsonEditRes = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.1-flash-image',
          prompt: 'Blend both photos',
          images: [
            { image_url: `data:image/png;base64,${pngB64}` },
            { image_url: 'https://cdn.example.com/input.png' },
          ],
        }),
      });
      expect(jsonEditRes.status).toBe(200);
      expect(seenEdits[0]?.contents?.[0]?.parts).toEqual([
        { inlineData: { mimeType: 'image/png', data: pngB64 } },
        { inlineData: { mimeType: 'image/png', data: pngB64 } },
        { text: 'Blend both photos' },
      ]);

      // 2. Multipart edit with stream: 'true' emits image_edit.completed SSE frame.
      const form = new FormData();
      form.append('model', 'gemini-3.1-flash-image');
      form.append('prompt', 'Add snow');
      form.append('stream', 'true');
      form.append('image', new Blob([pngBytes], { type: 'image/png' }), 'photo.png');
      const streamEditRes = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        body: form,
      });
      expect(streamEditRes.status).toBe(200);
      const sseText = await streamEditRes.text();
      expect(sseText).toContain('event: image_edit.completed\n');
      expect(sseText).toContain(`"b64_json":"${pngB64}"`);

      // 3. Rejects edit mask, file_id reference, and unreachable external image URL with 400 + param/code.
      const maskedRes = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.1-flash-image',
          prompt: 'Replace background',
          images: [{ image_url: `data:image/png;base64,${pngB64}` }],
          mask: { image_url: `data:image/png;base64,${pngB64}` },
        }),
      });
      expect(maskedRes.status).toBe(400);
      expect(await maskedRes.json()).toMatchObject({ error: { type: 'invalid_request_error', param: 'mask' } });

      const fileIdRes = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.1-flash-image',
          prompt: 'Replace background',
          images: [{ file_id: 'file_123' }],
        }),
      });
      expect(fileIdRes.status).toBe(400);
      expect(await fileIdRes.json()).toMatchObject({
        error: { type: 'invalid_request_error', param: 'images[0].file_id' },
      });

      const missingUrlRes = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.1-flash-image',
          prompt: 'Replace background',
          images: [{ image_url: 'https://cdn.example.com/missing.png' }],
        }),
      });
      expect(missingUrlRes.status).toBe(400);
      expect(await missingUrlRes.json()).toMatchObject({
        error: { type: 'invalid_request_error', param: 'images[0].image_url', code: 'invalid_value' },
      });

      const nonImageDataUrlRes = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.1-flash-image',
          prompt: 'Replace background',
          images: [{ image_url: 'data:application/pdf;base64,AQID' }],
        }),
      });
      expect(nonImageDataUrlRes.status).toBe(400);
      expect(await nonImageDataUrlRes.json()).toMatchObject({
        error: { type: 'invalid_request_error', param: 'images[0].image_url', code: 'invalid_value' },
      });

      // 4. Mixed generation alias fails over from gpt-image-2 (503) to gemini-3.1-flash-image (200).
      dialed.length = 0;
      const failoverRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mixed-image-alias',
          prompt: 'Draw a harbor',
        }),
      });
      expect(failoverRes.status).toBe(200);
      expect(dialed).toEqual(['openaiImagesGenerations', 'geminiGenerateContent']);

      await Promise.all(bg);
      const perfOps = (await env.repo.performance.listAll()).map(row => row.operation);
      expect(perfOps).toContain('image_edit');
      expect(perfOps).toContain('image_generation');
    });
  });

  it('serves image-only geminiGenerateContent models on both /v1/images/generations and /v1/images/edits', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const pngB64 = encodeBase64(pngBytes);
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];

    await seedImageModel(env, makeTestUpstreamModel({
      id: 'nano-banana-3',
      upstreamModelId: 'nano-banana-3',
      kind: 'generation',
      generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
      endpoints: { geminiGenerateContent: {} },
    }), 'up_nano');

    const app = mountImagesApp(env, bg);
    const seenPayloads: GeminiGenerateContentPayload<TextValue>[] = [];

    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (req, scope) => {
          seenPayloads.push(req.payload);
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              candidates: [{
                index: 0,
                content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: pngB64 } }] },
                finishReason: 'STOP',
              }],
            });
          })());
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
          };
        },
      },
    }, async () => {
      const genRes = await app.request('http://localhost/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'nano-banana-3', prompt: 'Draw a banana' }),
      });
      expect(genRes.status).toBe(200);
      expect(await genRes.json()).toMatchObject({ data: [{ b64_json: pngB64 }] });

      const editRes = await app.request('http://localhost/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'nano-banana-3',
          prompt: 'Make it gold',
          images: [{ image_url: `data:image/png;base64,${pngB64}` }],
        }),
      });
      expect(editRes.status).toBe(200);
      expect(await editRes.json()).toMatchObject({ data: [{ b64_json: pngB64 }] });
      expect(seenPayloads).toHaveLength(2);
      await Promise.all(bg);
    });
  });
});

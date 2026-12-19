import { describe, expect, it } from 'vitest';

import {
  serializeBufferedHttpResponseBody,
  type CompiledGatewayHttpRoute,
  type GatewayServices,
} from '../../../../src/pipelines/common/index.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import type { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { saveUpstreamForTest, tokenCountsFromUsage } from '@floway-dev/gateway-repo/testing';
import { encodeBase64 } from '@floway-dev/json-shared';
import {
  createHostScope,
  createStream,
  err,
  ok,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import { serializeSseFrame, type HttpRequestBody } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentResult,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  operationOk,
  type OperationStreamError,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();
const jsonBody = (value: unknown): HttpRequestBody => ({ kind: 'json', value });

// Minimal 8-byte PNG header + payload bytes for magic-byte sniffing.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
const PNG_B64 = encodeBase64(PNG_BYTES);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const GIF_B64 = encodeBase64(GIF_BYTES);

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_gem_img',
  kind: 'custom',
  name: 'Gemini Image Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 220,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const seedUpstream = async (
  repo: InMemoryRepo,
  record: UpstreamRecord,
  models: readonly ReturnType<typeof makeTestUpstreamModel>[],
): Promise<void> => {
  await saveUpstreamForTest(repo.upstreams, record);
  const stored = (await repo.upstreams.getById(record.id))!;
  await repo.upstreams.publishModelsRefresh({
    id: record.id,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: models.map(model => ({ source: 'auto' as const, model })),
  });
};

const runHttpEntry = async (
  compiled: CompiledGatewayHttpRoute,
  services: GatewayServices,
  request: {
    readonly url: string;
    readonly headers?: HttpHeaders;
    readonly body: HttpRequestBody;
  },
) => {
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: p => { bg.push(p); },
  });
  const call = host.run(compiled.entry, {
    'inbound.http.url': request.url,
    'inbound.http.method': 'POST',
    'inbound.http.headers': request.headers ?? [['content-type', 'application/json']],
    'inbound.http.body': request.body,
  }, services);

  const res = await call;
  let bodyText: string;
  const { head, body } = res['inbound.http.response'];
  if (body.kind === 'sse') {
    const parts: string[] = [];
    for await (const item of host.open(body.stream)) {
      if (item.ok) parts.push(serializeSseFrame(item.value));
    }
    bodyText = parts.join('');
  } else {
    bodyText = textDecoder.decode(serializeBufferedHttpResponseBody(body) ?? new Uint8Array(0));
  }
  host.cancel(call);
  host.close();
  await Promise.allSettled(bg);
  return { status: head.status, headers: head.headers, bodyText };
};

describe('chat/gemini-generate-content image generation routing', () => {
  it('routes lowercase responseModalities ["image"] with aspectRatio to openaiImagesGenerations and meters image usage', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'gpt-image-2.5-flare',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
      }),
    ]);

    const observed: OpenAIImagesGenerationsPayload[] = [];
    await withUpstreamHandlers({
      custom: {
        openaiImagesGenerations: async req => {
          observed.push(req.payload);
          return {
            response: operationOk({ status: 200, headers: [] }, {
              created: 1_700_000_000,
              output_format: 'png',
              data: [{ b64_json: PNG_B64 }],
              usage: {
                input_tokens: 18,
                output_tokens: 1024,
                total_tokens: 1042,
                input_tokens_details: { text_tokens: 18, image_tokens: 0 },
                output_tokens_details: { text_tokens: 0, image_tokens: 1024 },
              },
            }),
          };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-image-2.5-flare:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'A pixel art sunset over Tokyo' }] }],
          generationConfig: {
            responseModalities: ['image'],
            imageConfig: { aspectRatio: '16:9' },
          },
        }),
      });

      expect(res.status).toBe(200);
      expect(observed).toEqual([{
        prompt: 'A pixel art sunset over Tokyo',
        n: 1,
        size: '1536x1024',
      }]);

      const body = JSON.parse(res.bodyText) as GeminiGenerateContentResult;
      expect(typeof body.responseId).toBe('string');
      expect(body.responseId?.length).toBeGreaterThan(0);
      expect(body.responseId?.startsWith('resp_img_')).toBe(false);
      expect(body.candidates?.[0]?.finishReason).toBe('STOP');
      expect(body.candidates?.[0]?.content?.parts?.[0]?.inlineData).toEqual({
        mimeType: 'image/png',
        data: PNG_B64,
      });
      expect(body.usageMetadata).toEqual({
        promptTokenCount: 18,
        candidatesTokenCount: 1024,
        totalTokenCount: 1042,
        promptTokensDetails: [{ modality: 'TEXT', tokenCount: 18 }],
        candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1024 }],
      });

      const usage = await env.repo.usage.listAll();
      expect(usage).toHaveLength(1);
      expect(tokenCountsFromUsage(usage[0]!)).toMatchObject({
        input: 18,
        output_image: 1024,
      });
    });
  });

  it('routes requests with inline input images to openaiImagesEdits and transcodes unsupported GIF to WebP', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'gpt-image-2.5-flare',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
      }),
    ]);

    const observedEdits: OpenAIImagesEditsRequest[] = [];
    await withUpstreamHandlers({
      custom: {
        openaiImagesEdits: async req => {
          observedEdits.push(req.payload);
          return {
            response: operationOk({ status: 200, headers: [] }, {
              created: 1_700_000_000,
              output_format: 'jpeg',
              data: [{ b64_json: PNG_B64 }],
            }),
          };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-image-2.5-flare:generateContent',
        body: jsonBody({
          contents: [{
            role: 'user',
            parts: [
              { text: 'Make the sky purple' },
              { inlineData: { mimeType: 'image/png', data: PNG_B64 } },
              { inlineData: { mimeType: 'image/gif', data: GIF_B64 } },
            ],
          }],
          generationConfig: {
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: { aspectRatio: '9:16', background: 'OPAQUE' },
            responseFormat: { image: { mimeType: 'IMAGE_JPEG' } },
          },
        }),
      });

      expect(res.status).toBe(200);
      expect(observedEdits).toHaveLength(1);
      expect(observedEdits[0]?.parameters).toEqual({
        prompt: 'Make the sky purple',
        n: 1,
        size: '1024x1536',
        background: 'opaque',
        output_format: 'jpeg',
      });
      expect(observedEdits[0]?.images).toHaveLength(2);
      expect(observedEdits[0]?.images[0]?.type).toBe('upload');
      if (observedEdits[0]?.images[0]?.type === 'upload') {
        expect(observedEdits[0].images[0].file.mediaType).toBe('image/png');
      }
      if (observedEdits[0]?.images[1]?.type === 'upload') {
        expect(observedEdits[0].images[1].file.mediaType).toBe('image/webp');
      }
      const body = JSON.parse(res.bodyText) as GeminiGenerateContentResult;
      expect(body.candidates?.[0]?.content?.parts?.[0]?.inlineData?.mimeType).toBe('image/jpeg');
    });
  });

  it('enforces modality compatibility and fails over from native Gemini image upstream to OpenAI image upstream', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gem_native', sortOrder: 0 }), [
      makeTestUpstreamModel({
        id: 'gemini-3.1-flash-image',
        kind: 'generation',
        endpoints: { geminiGenerateContent: {} },
      }),
      makeTestUpstreamModel({
        id: 'text-only-chat',
        kind: 'generation',
        endpoints: { openaiChatCompletions: {} },
      }),
    ]);
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_img_fallback', sortOrder: 1 }), [
      makeTestUpstreamModel({
        id: 'gemini-3.1-flash-image',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
      }),
      makeTestUpstreamModel({
        id: 'image-only-model',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {} },
      }),
    ]);

    const dialed: string[] = [];
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async req => {
          dialed.push(`gemini:${req.upstream.id}`);
          return {
            response: err({
              kind: 'raw',
              head: { status: 503, headers: [] },
              body: { kind: 'text', text: 'overloaded' },
            }),
          };
        },
        openaiImagesGenerations: async req => {
          dialed.push(`images:${req.upstream.id}`);
          return {
            response: operationOk({ status: 200, headers: [] }, {
              created: 1_700_000_000,
              output_format: 'png',
              data: [{ b64_json: PNG_B64 }],
            }),
          };
        },
      },
    }, async () => {
      const failoverRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-3.1-flash-image:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Draw a mountain' }] }],
          generationConfig: { responseModalities: ['image'] },
        }),
      });
      expect(failoverRes.status).toBe(200);
      expect(dialed).toEqual(['gemini:up_gem_native', 'images:up_img_fallback']);

      const textOnlyRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/text-only-chat:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Draw a cat' }] }],
          generationConfig: { responseModalities: ['image'] },
        }),
      });
      expect(textOnlyRes.status).toBe(400);
      expect(JSON.parse(textOnlyRes.bodyText)).toMatchObject({ error: { code: 400, status: 'INVALID_ARGUMENT' } });

      const imageWithoutModality = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/image-only-model:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
        }),
      });
      expect(imageWithoutModality.status).toBe(400);
      expect(JSON.parse(imageWithoutModality.bodyText)).toMatchObject({ error: { code: 400, status: 'INVALID_ARGUMENT' } });
    });
  });

  it('translates upstream OpenAI Images errors to Gemini RPC error envelopes and streams SSE responses', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'gpt-image-2.5-flare',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {} },
      }),
    ]);

    let fail = true;
    await withUpstreamHandlers({
      custom: {
        openaiImagesGenerations: async () => {
          if (fail) {
            return {
              response: err({
                kind: 'protocol',
                head: { status: 400, headers: [['content-type', 'application/json']] },
                error: { error: { message: 'Safety policy rejected prompt.', type: 'invalid_request_error', code: 'content_policy_violation' } },
              }),
            };
          }
          return {
            response: operationOk({ status: 200, headers: [] }, {
              created: 1_700_000_000,
              output_format: 'png',
              data: [{ b64_json: PNG_B64 }],
            }),
          };
        },
      },
    }, async () => {
      const dump = new DumpAccumulator(
        makeTestApiKey({ dumpRetentionSeconds: 3600 }),
        {
          method: 'POST',
          path: '/v1beta/models/gpt-image-2.5-flare:generateContent',
          headers: [['content-type', 'application/json']],
          bodyByteLength: 2,
          streamError: null,
        },
        new Uint8Array([123, 125]),
        Date.now(),
        { repo: env.repo, dumpStore: env.bindings.dumpStore, dumpBroker: env.bindings.dumpBroker },
      );
      const errRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, { ...env.services, dump }, {
        url: 'http://localhost/v1beta/models/gpt-image-2.5-flare:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'blocked' }] }],
          generationConfig: { responseModalities: ['image'] },
        }),
      });
      expect(errRes.status).toBe(400);
      expect(JSON.parse(errRes.bodyText)).toEqual({
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Safety policy rejected prompt.',
          details: [{
            '@type': 'type.googleapis.com/google.protobuf.Struct',
            value: { code: 'content_policy_violation', type: 'invalid_request_error' },
          }],
        },
      });
      await dump.writeCaptured({
        status: 400,
        headers: [['content-type', 'application/json']],
        rawCaptured: true,
        streamed: false,
        bytes: new Uint8Array(),
        payloadBytes: 0,
        streamError: null,
      });
      expect(env.dumpStubs.stored[0]?.record.meta.targetApi).toBe('openaiImagesGenerations');
      expect(env.dumpStubs.stored[0]?.record.response.upstream?.status).toBe(400);

      fail = false;
      const sseRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-image-2.5-flare:streamGenerateContent?alt=sse',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'a lighthouse' }] }],
          generationConfig: { responseModalities: ['image'] },
        }),
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.bodyText).toContain('data: ');
      expect(sseRes.bodyText).toContain(PNG_B64);
      expect(sseRes.bodyText).not.toContain('[DONE]');
    });
  });

  it('passes native Gemini image generation requests untouched and meters image operation and modality tokens', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'gemini-3.1-flash-image',
        kind: 'generation',
        generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
        endpoints: { geminiGenerateContent: {} },
      }),
    ]);

    let observedModalities: string[] | undefined;
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (req, scope) => {
          observedModalities = req.payload.generationConfig?.responseModalities;
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              candidates: [{
                index: 0,
                content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: PNG_B64 } }] },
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
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-3.1-flash-image:generateContent',
        body: jsonBody({
          contents: [{
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/png', data: PNG_B64 } },
              { text: 'Draw a tree' },
            ],
          }],
          generationConfig: { responseModalities: ['image'] },
        }),
      });
      expect(res.status).toBe(200);
      expect(observedModalities).toEqual(['image']);
      const body = JSON.parse(res.bodyText) as GeminiGenerateContentResult;
      expect(body.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data).toBe(PNG_B64);

      const [usage] = await env.repo.usage.listAll();
      expect(tokenCountsFromUsage(usage!)).toMatchObject({
        input: 1131,
        output_image: 747,
      });
      const [perf] = await env.repo.performance.listAll();
      expect(perf).toMatchObject({ operation: 'image_edit', requests: 1, errorsNoOutput: 0 });
    });
  });

  it('supports imageOutputOptions.{mimeType,compressionQuality}, named AspectRatio enums, symbolic imageSize, and rejects invalid imageSize', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'gpt-image-2.5-flare',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {} },
      }),
    ]);

    const observed: OpenAIImagesGenerationsPayload[] = [];
    await withUpstreamHandlers({
      custom: {
        openaiImagesGenerations: async req => {
          observed.push(req.payload);
          return {
            response: operationOk({ status: 200, headers: [] }, {
              created: 1_700_000_000,
              output_format: 'jpeg',
              data: [{ b64_json: PNG_B64 }],
            }),
          };
        },
      },
    }, async () => {
      const okRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-image-2.5-flare:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'A sunset' }] }],
          generationConfig: {
            responseModalities: ['IMAGE'],
            imageConfig: {
              aspectRatio: 'ASPECT_RATIO_SIXTEEN_BY_NINE',
              imageSize: '512px',
              imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 85 },
            },
          },
        }),
      });
      expect(okRes.status).toBe(200);
      expect(observed).toEqual([{
        prompt: 'A sunset',
        n: 1,
        size: '1536x1024',
        output_format: 'jpeg',
        output_compression: 85,
      }]);

      const badSizeRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-image-2.5-flare:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'A sunset' }] }],
          generationConfig: {
            responseModalities: ['IMAGE'],
            imageConfig: { imageSize: '99K' },
          },
        }),
      });
      expect(badSizeRes.status).toBe(400);
      expect(JSON.parse(badSizeRes.bodyText)).toMatchObject({ error: { code: 400, status: 'INVALID_ARGUMENT' } });
    });
  });

  it('rejects image-only geminiGenerateContent models on text routes while serving image-modality GenerateContent', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'nano-banana-3',
        kind: 'generation',
        generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
        endpoints: { geminiGenerateContent: {} },
      }),
    ]);

    let calls = 0;
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (_req, scope) => {
          calls += 1;
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              candidates: [{
                index: 0,
                content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: PNG_B64 } }] },
                finishReason: 'STOP',
              }],
            });
          })());
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      const textOnlyGemini = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/nano-banana-3:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Just chat' }] }],
        }),
      });
      expect(textOnlyGemini.status).toBe(400);
      expect(JSON.parse(textOnlyGemini.bodyText)).toMatchObject({
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Model nano-banana-3 is an image generation model; set generationConfig.responseModalities to include "IMAGE".',
        },
      });

      const chatCompletions = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env.services, {
        url: 'http://localhost/v1/chat/completions',
        body: jsonBody({ model: 'nano-banana-3', messages: [{ role: 'user', content: 'Hello' }] }),
      });
      expect(chatCompletions.status).toBe(400);

      const responses = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env.services, {
        url: 'http://localhost/v1/responses',
        body: jsonBody({ model: 'nano-banana-3', input: 'Hello' }),
      });
      expect(responses.status).toBe(400);

      const messages = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        url: 'http://localhost/v1/messages',
        body: jsonBody({ model: 'nano-banana-3', max_tokens: 16, messages: [{ role: 'user', content: 'Hello' }] }),
      });
      expect(messages.status).toBe(400);

      const countTokens = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessagesCountTokens, env.services, {
        url: 'http://localhost/v1/messages/count_tokens',
        body: jsonBody({ model: 'nano-banana-3', messages: [{ role: 'user', content: 'Hello' }] }),
      });
      expect(countTokens.status).toBe(400);

      const completions = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        url: 'http://localhost/v1/completions',
        body: jsonBody({ model: 'nano-banana-3', prompt: 'Hello' }),
      });
      expect(completions.status).toBe(400);
      expect(calls).toBe(0);

      const imageGemini = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/nano-banana-3:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Draw a banana' }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
      });
      expect(imageGemini.status).toBe(200);
      expect(calls).toBe(1);
    });
  });

  it('routes mixed-endpoint models natively via geminiGenerateContent for both text and image turns', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'mixed-model',
        kind: 'generation',
        endpoints: { geminiGenerateContent: {}, openaiImagesGenerations: {} },
      }),
    ]);

    const seenTargets: string[] = [];
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (_req, scope) => {
          seenTargets.push('geminiGenerateContent');
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              candidates: [{
                index: 0,
                content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: PNG_B64 } }] },
                finishReason: 'STOP',
              }],
            });
          })());
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
        openaiImagesGenerations: async () => {
          seenTargets.push('openaiImagesGenerations');
          throw new Error('should prefer native geminiGenerateContent on mixed-endpoint model');
        },
      },
    }, async () => {
      const textRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/mixed-model:generateContent',
        body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] }),
      });
      expect(textRes.status).toBe(200);

      const imageRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/mixed-model:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Draw a star' }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
      });
      expect(imageRes.status).toBe(200);
      expect(seenTargets).toEqual(['geminiGenerateContent', 'geminiGenerateContent']);
    });
  });

  it('handles empty scalar failover, streaming OpenAI in-band errors, and verbatim raw JSON errors', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_img_a', sortOrder: 0 }), [
      makeTestUpstreamModel({
        id: 'gpt-image-failover',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {} },
      }),
    ]);
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_img_b', sortOrder: 1 }), [
      makeTestUpstreamModel({
        id: 'gpt-image-failover',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {} },
      }),
    ]);

    let scenario: 'empty-scalar-failover' | 'sse-policy-error' | 'raw-json-422' = 'empty-scalar-failover';
    const dialed: string[] = [];
    await withUpstreamHandlers({
      custom: {
        openaiImagesGenerations: async (req, scope) => {
          dialed.push(req.upstream.id);
          if (scenario === 'empty-scalar-failover') {
            if (req.upstream.id === 'up_img_a') {
              return {
                response: operationOk({ status: 200, headers: [] }, {
                  created: 1_700_000_000,
                  data: [],
                }),
              };
            }
            return {
              response: operationOk({ status: 200, headers: [] }, {
                created: 1_700_000_000,
                output_format: 'png',
                data: [{ b64_json: PNG_B64 }],
              }),
            };
          }
          if (scenario === 'sse-policy-error') {
            const event = {
              type: 'error' as const,
              error: {
                type: 'invalid_request_error',
                code: 'content_policy_violation',
                message: 'Blocked during streaming generation.',
              },
            };
            const stream = createStream<Result<OpenAIImagesStreamItem, OperationStreamError>>(scope, () => (async function* () {
              yield ok({
                event,
                frame: { type: 'sse', event: 'error', data: JSON.stringify(event) },
              });
            })());
            return {
              response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
            };
          }
          return {
            response: err({
              kind: 'raw',
              head: { status: 422, headers: [['content-type', 'application/json'], ['x-upstream-err', 'yes']] },
              body: { kind: 'json', value: { detail: 'unprocessable payload', reason: 'custom_validation' } },
            }),
          };
        },
      },
    }, async () => {
      // 1. Scalar empty data: [] fails synchronously with 502 and triggers failover to the second candidate.
      const failoverRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-image-failover:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Draw a cloud' }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
      });
      expect(failoverRes.status).toBe(200);
      expect(dialed).toEqual(['up_img_a', 'up_img_b']);

      // 2. OpenAI streaming in-band content_policy_violation translates to Gemini 400 INVALID_ARGUMENT.
      scenario = 'sse-policy-error';
      const ssePolicyRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-image-failover:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'blocked' }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
      });
      expect(ssePolicyRes.status).toBe(400);
      expect(JSON.parse(ssePolicyRes.bodyText)).toMatchObject({
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Blocked during streaming generation.',
        },
      });

      // 3. Non-standard raw JSON upstream error preserves original HTTP status, headers, and JSON body verbatim.
      scenario = 'raw-json-422';
      const raw422Res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-image-failover:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'custom error' }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
      });
      expect(raw422Res.status).toBe(422);
      expect(raw422Res.headers.some(([name, value]) => name.toLowerCase() === 'x-upstream-err' && value === 'yes')).toBe(true);
      expect(JSON.parse(raw422Res.bodyText)).toEqual({
        detail: 'unprocessable payload',
        reason: 'custom_validation',
      });
    });
  });
});

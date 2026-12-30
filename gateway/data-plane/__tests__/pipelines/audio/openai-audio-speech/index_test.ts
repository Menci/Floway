import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { servePipelineHttp } from '../../../../src/hosts/http.ts';
import { openaiAudioSpeechUsageOptions } from '../../../../src/pipelines/audio/openai-audio-speech/lib/usage.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import { mountDataPlane } from '../../../../src/routes.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import { initBackgroundSchedulerResolver, initGatewayRuntimeBindingsResolver } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import {
  createStream,
  err,
  ok,
  type Result,
} from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import { sseFrame } from '@floway-dev/protocols/common';
import type {
  OpenAIAudioSpeechPayload,
  OpenAIAudioSpeechStreamItem,
} from '@floway-dev/protocols/openai-audio';
import {
  operationOk,
  toUpstreamSnapshot,
  type OperationStreamError,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const makeSpeechUpstreamRecord = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Speech ${id}`,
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

const seedSpeechModel = async (
  env: ReturnType<typeof createTestPipelineEnv>,
  upstreamId = 'up_speech',
): Promise<void> => {
  await saveUpstreamForTest(env.repo.upstreams, makeSpeechUpstreamRecord(upstreamId));
  const stored = (await env.repo.upstreams.getById(upstreamId))!;
  await env.repo.upstreams.publishModelsRefresh({
    id: upstreamId,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: [
      {
        source: 'manual',
        model: makeTestUpstreamModel({
          id: 'gpt-4o-mini-tts',
          upstreamModelId: 'gpt-4o-mini-tts-wire',
          kind: 'speech',
          endpoints: { openaiAudioSpeech: {} },
          pricing: {
            entries: [{
              rates: {
                input_tokens: '0.0000006',
                output_tokens: '0.000012',
              },
            }],
          },
        }),
      },
      {
        source: 'manual',
        model: makeTestUpstreamModel({
          id: 'chat-only',
          upstreamModelId: 'chat-only-wire',
          kind: 'generation',
          endpoints: { openaiChatCompletions: {} },
        }),
      },
    ],
  });
};

const mountSpeechApp = (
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
  const entry = getCompiledDataPlane().httpRoutes.openaiAudioSpeech;
  app.post('/v1/audio/speech', c => servePipelineHttp(c, entry));
  return app;
};

afterEach(() => {
  vi.restoreAllMocks();
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('pipelines/audio/openai-audio-speech', () => {
  it('mounts /v1/audio/speech and /audio/speech, streams raw audio bytes incrementally, preserves content-type, and records request-only usage + TTFT', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await env.repo.users.save(env.services.auth.user);
    await env.repo.apiKeys.save(env.services.auth.apiKey);
    await seedSpeechModel(env);

    initRuntimeKind('node');
    initEnv(() => undefined);
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
    initGatewayRuntimeBindingsResolver(() => env.bindings);
    const app = new Hono<{ Variables: AuthVars }>();
    mountDataPlane(app);

    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>(resolve => { releaseSecondChunk = resolve; });
    const seenPayloads: OpenAIAudioSpeechPayload[] = [];

    await withUpstreamHandlers({
      custom: {
        openaiAudioSpeech: async ({ payload }, scope) => {
          seenPayloads.push(payload);
          const stream = createStream<Result<OpenAIAudioSpeechStreamItem, OperationStreamError>>(scope, () => (async function* () {
            yield ok({ kind: 'audio', chunk: new Uint8Array([0x49, 0x44, 0x33]) });
            await secondChunkGate;
            yield ok({ kind: 'audio', chunk: new Uint8Array([0xff, 0xfb, 0x90]) });
          })());
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'audio/mpeg'], ['x-audio-trace', 'tr-mp3']] },
              stream,
            ),
          };
        },
      },
    }, async () => {
      const res = await app.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${env.services.auth.apiKey.key}`,
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini-tts',
          input: 'Hello world',
          voice: { id: 'voice_custom_1' },
          response_format: 'mp3',
          speed: 1.25,
          instructions: 'Warm tone',
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('audio/mpeg');
      expect(res.headers.get('x-audio-trace')).toBe('tr-mp3');

      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(Array.from(first.value!)).toEqual([0x49, 0x44, 0x33]);

      releaseSecondChunk();
      const second = await reader.read();
      expect(second.done).toBe(false);
      expect(Array.from(second.value!)).toEqual([0xff, 0xfb, 0x90]);
      expect((await reader.read()).done).toBe(true);

      const res2 = await app.request('http://localhost/audio/speech', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${env.services.auth.apiKey.key}`,
        },
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'Second', voice: 'alloy' }),
      });
      expect(res2.status).toBe(200);
      expect(new Uint8Array(await res2.arrayBuffer())).toEqual(new Uint8Array([0x49, 0x44, 0x33, 0xff, 0xfb, 0x90]));
    });

    await Promise.all(bg);
    expect(seenPayloads[0]).toStrictEqual({
      input: 'Hello world',
      voice: { id: 'voice_custom_1' },
      response_format: 'mp3',
      speed: 1.25,
      instructions: 'Warm tone',
    });

    const [usage] = await env.repo.usage.listAll();
    expect(usage).toMatchObject({ model: 'gpt-4o-mini-tts', requests: 2, metrics: [] });
    const [perf] = await env.repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'audio_speech', requests: 2, errorsNoOutput: 0 });
  });

  it('aborts the raw audio HTTP stream on mid-stream upstream error rather than closing silently with truncated bytes', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedSpeechModel(env);
    const app = mountSpeechApp(env, bg);

    await withUpstreamHandlers({
      custom: {
        openaiAudioSpeech: async (_req, scope) => {
          const stream = createStream<Result<OpenAIAudioSpeechStreamItem, OperationStreamError>>(scope, () => (async function* () {
            yield ok({ kind: 'audio', chunk: new Uint8Array([1, 2, 3]) });
            yield err({ kind: 'transport', error: { kind: 'transport', error: new Error('upstream reset') } });
          })());
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk({ status: 200, headers: [['content-type', 'audio/mpeg']] }, stream),
          };
        },
      },
    }, async () => {
      const res = await app.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'hi', voice: 'alloy' }),
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(Array.from(first.value!)).toEqual([1, 2, 3]);
      await expect(reader.read()).rejects.toThrow('upstream reset');
    });

    await Promise.all(bg);
    expect(await env.repo.usage.listAll()).toEqual([]);
    expect((await env.repo.performance.listAll())[0]).toMatchObject({
      operation: 'audio_speech',
      errorsNoOutput: 1,
    });
    expect(env.dumpStubs.stored[0]!.record.meta.error).toMatchObject({
      kind: 'failed',
      reason: expect.stringContaining('upstream reset'),
    });
  });

  it('streams SSE preserving upstream status, bills speech.audio.done token usage, handles in-band errors, and falls back on malformed usage', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedSpeechModel(env);
    const app = mountSpeechApp(env, bg);

    await withUpstreamHandlers({
      custom: {
        openaiAudioSpeech: async (_req, scope) => {
          const stream = createStream<Result<OpenAIAudioSpeechStreamItem, OperationStreamError>>(scope, () => (async function* () {
            const delta = { type: 'speech.audio.delta', audio: 'AAAA' };
            yield ok({ kind: 'sse', frame: sseFrame(JSON.stringify(delta)), event: delta });
            const done = {
              type: 'speech.audio.done',
              usage: { input_tokens: 12, output_tokens: 250, total_tokens: 262 },
            };
            yield ok({ kind: 'sse', frame: sseFrame(JSON.stringify(done)), event: done });
          })());
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 201, headers: [['content-type', 'text/event-stream'], ['x-sse-trace', 'tr-speech-sse']] },
              stream,
            ),
          };
        },
      },
    }, async () => {
      const res = await app.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'Hello SSE', voice: 'alloy', stream_format: 'sse' }),
      });

      expect(res.status).toBe(201);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      expect(res.headers.get('x-sse-trace')).toBe('tr-speech-sse');
      const bodyText = await res.text();
      expect(bodyText).toContain('speech.audio.delta');
      expect(bodyText).toContain('speech.audio.done');
    });

    await Promise.all(bg);
    const [usage] = await env.repo.usage.listAll();
    expect(usage!.metrics).toEqual([
      { metric: 'input_tokens', quantity: '12', unitPrice: '0.0000006' },
      { metric: 'output_tokens', quantity: '250', unitPrice: '0.000012' },
    ]);
    expect((await env.repo.performance.listAll())[0]).toMatchObject({
      operation: 'audio_speech',
      errorsNoOutput: 0,
    });
    expect(env.dumpStubs.stored[0]!.record.response.body.type).toBe('stream');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const usageCtx = {
      upstream: toUpstreamSnapshot({ ...makeSpeechUpstreamRecord('up_speech'), version: 1 }),
      model: makeTestUpstreamModel({ id: 'gpt-4o-mini-tts', kind: 'speech', endpoints: { openaiAudioSpeech: {} } }),
      identity: { model: 'gpt-4o-mini-tts', upstream: 'up_speech', pricing: null },
      head: { status: 200, headers: [] as const },
    };
    const malformedAcc = openaiAudioSpeechUsageOptions.createStreamAccumulator!(usageCtx);
    const malformedDone = {
      type: 'speech.audio.done',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 99 },
    };
    malformedAcc.observe({ kind: 'sse', frame: sseFrame(JSON.stringify(malformedDone)), event: malformedDone });
    expect(malformedAcc.finish({ completedNormally: true, aborted: false, panicked: false })).toEqual([
      { identity: usageCtx.identity, quantities: {} },
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const missingUsageAcc = openaiAudioSpeechUsageOptions.createStreamAccumulator!(usageCtx);
    const missingUsageDone = { type: 'speech.audio.done' };
    missingUsageAcc.observe({ kind: 'sse', frame: sseFrame(JSON.stringify(missingUsageDone)), event: missingUsageDone });
    expect(missingUsageAcc.finish({ completedNormally: true, aborted: false, panicked: false })).toEqual([
      { identity: usageCtx.identity, quantities: {} },
    ]);

    const envErr = createTestPipelineEnv();
    const bgErr: Promise<unknown>[] = [];
    await seedSpeechModel(envErr);
    const errApp = mountSpeechApp(envErr, bgErr);
    await withUpstreamHandlers({
      custom: {
        openaiAudioSpeech: async (_req, scope) => {
          const stream = createStream<Result<OpenAIAudioSpeechStreamItem, OperationStreamError>>(scope, () => (async function* () {
            const event = { error: { message: 'voice unavailable', type: 'server_error' } };
            yield ok({ kind: 'sse', frame: sseFrame(JSON.stringify(event)), event });
          })());
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
          };
        },
      },
    }, async () => {
      const res = await errApp.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'hi', voice: 'alloy', stream_format: 'sse' }),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('voice unavailable');
    });
    await Promise.all(bgErr);
    expect((await envErr.repo.performance.listAll())[0]!.errorsNoOutput).toBe(1);
  });

  it('rejects malformed payloads, unknown/unsupported models, and wraps non-JSON upstream errors', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedSpeechModel(env);
    const app = mountSpeechApp(env, bg);

    await withUpstreamHandlers({
      custom: {
        openaiAudioSpeech: async () => ({
          response: err({
            kind: 'raw',
            head: { status: 503, headers: [['content-type', 'text/plain']] },
            body: { kind: 'text', text: 'tts backend overloaded' },
          }),
        }),
      },
    }, async () => {
      const badJson = await app.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid',
      });
      expect(badJson.status).toBe(400);

      const missingModel = await app.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'hi', voice: 'alloy' }),
      });
      expect(missingModel.status).toBe(400);

      const missingInput = await app.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'alloy' }),
      });
      expect(missingInput.status).toBe(400);

      const unknownModel = await app.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'does-not-exist', input: 'hi', voice: 'alloy' }),
      });
      expect(unknownModel.status).toBe(404);

      const unsupportedModel = await app.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'chat-only', input: 'hi', voice: 'alloy' }),
      });
      expect(unsupportedModel.status).toBe(400);

      const rawErr = await app.request('http://localhost/v1/audio/speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'hi', voice: 'alloy' }),
      });
      expect(rawErr.status).toBe(503);
      expect(await rawErr.json()).toMatchObject({
        error: { message: expect.stringContaining('tts backend overloaded') },
      });
    });

    await Promise.all(bg);
  });
});

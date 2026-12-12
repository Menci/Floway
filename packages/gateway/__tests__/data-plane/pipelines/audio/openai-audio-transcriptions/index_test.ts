import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { servePipelineHttp } from '../../../../../src/data-plane/hosts/http.ts';
import { openaiAudioTranscriptionsEntry } from '../../../../../src/data-plane/pipelines/audio/openai-audio-transcriptions/index.ts';
import { openaiAudioTranscriptionUsageMeasurement } from '../../../../../src/data-plane/pipelines/audio/openai-audio-transcriptions/lib/usage.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../../../src/data-plane/pipelines/common/index.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import { initBackgroundSchedulerResolver } from '../../../../../src/runtime/background.ts';
import { initGatewayRuntimeBindingsResolver } from '../../../../../src/runtime/bindings.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import { trackBackground } from '../../../../test-utils/background-tracker.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import {
  createStream,
  err,
  ok,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import { sseFrame } from '@floway-dev/protocols/common';
import type {
  OpenAIAudioTranscriptionRequest,
  OpenAIAudioTranscriptionStreamItem,
} from '@floway-dev/protocols/openai-audio';
import {
  operationOk,
  type OperationStreamError,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const makeAudioUpstreamRecord = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Audio ${id}`,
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

const seedAudioModel = async (
  env: ReturnType<typeof createTestPipelineEnv>,
  upstreamId = 'up_audio',
): Promise<void> => {
  await saveUpstreamForTest(env.repo.upstreams, makeAudioUpstreamRecord(upstreamId));
  const stored = (await env.repo.upstreams.getById(upstreamId))!;
  await env.repo.upstreams.publishModelsRefresh({
    id: upstreamId,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: [{
      source: 'manual',
      model: makeTestUpstreamModel({
        id: 'gpt-4o-transcribe',
        upstreamModelId: 'gpt-4o-transcribe-raw',
        kind: 'transcription',
        endpoints: { openaiAudioTranscriptions: {} },
        pricing: {
          entries: [{
            rates: {
              input_tokens: '0.000001',
              input_audio_tokens: '0.000002',
              output_tokens: '0.000004',
            },
          }],
        },
      }),
    }],
  });
};

const makeTranscriptionForm = (extraFields: readonly [string, string][] = []): FormData => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' }), 'meeting.wav');
  for (const [k, v] of extraFields) form.append(k, v);
  form.append('model', 'gpt-4o-transcribe');
  return form;
};

const mountAudioApp = (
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
  app.post('/v1/audio/transcriptions', c => servePipelineHttp(c, openaiAudioTranscriptionsEntry));
  return app;
};

afterEach(() => {
  vi.useRealTimers();
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('pipelines/audio/openai-audio-transcriptions', () => {
  it('parses multipart into ordered byte-valued UploadedFile entries and bills non-streaming JSON & non-JSON responses', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedAudioModel(env);

    let seenRequest: OpenAIAudioTranscriptionRequest | undefined;
    const app = mountAudioApp(env, bg);
    const res = await withUpstreamHandlers({
      custom: {
        openaiAudioTranscriptions: async ({ payload }) => {
          seenRequest = payload;
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              {
                status: 200,
                headers: [
                  ['content-type', 'Application/Vnd.OpenAI+JSON; charset=utf-8'],
                  ['x-provider-trace', 'trace-a'],
                ],
              },
              {
                kind: 'json',
                value: {
                  text: 'hello world',
                  usage: {
                    type: 'tokens',
                    input_tokens: 14,
                    input_token_details: { text_tokens: 4, audio_tokens: 10 },
                    output_tokens: 45,
                    total_tokens: 59,
                  },
                },
              },
            ),
          };
        },
      },
    }, () => app.request('http://localhost/v1/audio/transcriptions', {
      method: 'POST',
      body: makeTranscriptionForm([
        ['language', 'en'],
        ['timestamp_granularities[]', 'word'],
        ['timestamp_granularities[]', 'segment'],
      ]),
    }));

    expect(res.status).toBe(200);
    expect(res.headers.get('x-provider-trace')).toBe('trace-a');
    expect(await res.json()).toMatchObject({ text: 'hello world' });

    expect(seenRequest?.entries.map(e => e.name)).toEqual([
      'file',
      'language',
      'timestamp_granularities[]',
      'timestamp_granularities[]',
      'model',
    ]);
    const fileEntry = seenRequest!.entries[0]!.value;
    expect(typeof fileEntry).toBe('object');
    if (typeof fileEntry !== 'string') {
      expect(fileEntry.name).toBe('meeting.wav');
      expect(fileEntry.mediaType).toBe('audio/wav');
      expect(fileEntry.bytes).toBeInstanceOf(Uint8Array);
      expect(fileEntry.bytes).not.toBeInstanceOf(Blob);
      expect(Array.from(fileEntry.bytes)).toEqual([1, 2, 3, 4]);
    }

    await Promise.all(bg);
    const [usage] = await env.repo.usage.listAll();
    expect(usage!.metrics).toEqual([
      { metric: 'input_tokens', quantity: '4', unitPrice: '0.000001' },
      { metric: 'input_audio_tokens', quantity: '10', unitPrice: '0.000002' },
      { metric: 'output_tokens', quantity: '45', unitPrice: '0.000004' },
    ]);

    // Malformed 2xx JSON does NOT fail response; falls back to request-only usage.
    const envMalformed = createTestPipelineEnv();
    const bgMalformed: Promise<unknown>[] = [];
    await seedAudioModel(envMalformed);
    const malformedApp = mountAudioApp(envMalformed, bgMalformed);
    const malformedRes = await withUpstreamHandlers({
      custom: {
        openaiAudioTranscriptions: async () => ({
          'outbound.http.dialStartedAt': performance.now(),
          response: operationOk(
            { status: 200, headers: [['content-type', 'application/json']] },
            { kind: 'text', text: 'not valid json' },
          ),
        }),
      },
    }, () => malformedApp.request('http://localhost/v1/audio/transcriptions', {
      method: 'POST',
      body: makeTranscriptionForm(),
    }));
    expect(malformedRes.status).toBe(200);
    expect(await malformedRes.text()).toBe('not valid json');
    await Promise.all(bgMalformed);
    expect((await envMalformed.repo.usage.listAll())[0]!.metrics).toEqual([]);

    // Non-JSON response (text/vtt) forwards exact bytes & content-type verbatim.
    const vttRes = await withUpstreamHandlers({
      custom: {
        openaiAudioTranscriptions: async () => ({
          'outbound.http.dialStartedAt': performance.now(),
          response: operationOk(
            { status: 200, headers: [['content-type', 'text/vtt']] },
            { kind: 'text', text: 'WEBVTT\n\n00:00.000 --> 00:01.000\nhello\n' },
          ),
        }),
      },
    }, () => malformedApp.request('http://localhost/v1/audio/transcriptions', {
      method: 'POST',
      body: makeTranscriptionForm([['response_format', 'vtt']]),
    }));
    expect(vttRes.status).toBe(200);
    expect(vttRes.headers.get('content-type')).toBe('text/vtt');
    expect(await vttRes.text()).toContain('WEBVTT');
    await Promise.all(bgMalformed);

    // Duration usage unit check.
    expect(openaiAudioTranscriptionUsageMeasurement({ duration: 12.5 }).quantities).toEqual({
      input_audio_seconds: '12.5',
    });

    // Validation rejections: non-multipart, missing model, missing file.
    await withUpstreamHandlers({
      custom: {
        openaiAudioTranscriptions: async () => {
          throw new Error('must not dispatch');
        },
      },
    }, async () => {
      const badMedia = await app.request('http://localhost/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(badMedia.status).toBe(400);
      expect(await badMedia.json()).toMatchObject({ error: { type: 'invalid_request_error' } });

      const noFileForm = new FormData();
      noFileForm.append('model', 'gpt-4o-transcribe');
      const noFileRes = await app.request('http://localhost/v1/audio/transcriptions', {
        method: 'POST',
        body: noFileForm,
      });
      expect(noFileRes.status).toBe(400);
      expect(await noFileRes.json()).toMatchObject({ error: { type: 'invalid_request_error' } });
    });
    await Promise.all(bg);
  });

  it('streams SSE with keepalive, dump frames, usage from transcript.text.done, and native error event handling', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedAudioModel(env);

    vi.useFakeTimers();
    let releaseDone!: () => void;
    const doneGate = new Promise<void>(resolve => { releaseDone = resolve; });
    const app = mountAudioApp(env, bg);

    await withUpstreamHandlers({
      custom: {
        openaiAudioTranscriptions: async (_req, scope) => {
          const stream: Stream<OpenAIAudioTranscriptionStreamItem, OperationStreamError> = createStream(scope, () => (async function* () {
            const delta = { type: 'transcript.text.delta', delta: 'hel' };
            yield ok({ frame: sseFrame(JSON.stringify(delta)), event: delta });
            await doneGate;
            const done = {
              type: 'transcript.text.done',
              text: 'hello',
              usage: { type: 'tokens', input_tokens: 3, output_tokens: 1, total_tokens: 4 },
            };
            yield ok({ frame: sseFrame(JSON.stringify(done)), event: done });
          })());
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 201, headers: [['content-type', 'text/event-stream'], ['x-stream-trace', 'tr-sse']] },
              stream,
            ),
          };
        },
      },
    }, async () => {
      const res = await app.request('http://localhost/v1/audio/transcriptions', {
        method: 'POST',
        body: makeTranscriptionForm([['stream', 'true']]),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('x-stream-trace')).toBe('tr-sse');
      expect(res.headers.get('content-type')).toContain('text/event-stream');

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const firstChunk = decoder.decode((await reader.read()).value);
      expect(firstChunk).toContain('transcript.text.delta');

      const keepAliveRead = reader.read();
      await vi.advanceTimersByTimeAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
      const keepAliveChunk = decoder.decode((await keepAliveRead).value);
      expect(keepAliveChunk).toContain(': keepalive\n\n');

      releaseDone();
      const chunks = [firstChunk, keepAliveChunk];
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(decoder.decode(next.value));
      }
      vi.useRealTimers();

      const body = chunks.join('');
      expect(body).toContain('transcript.text.done');
    });

    await Promise.all(bg);
    const [usage] = await env.repo.usage.listAll();
    expect(usage!.metrics.map(m => ({ metric: m.metric, quantity: m.quantity }))).toEqual([
      { metric: 'input_tokens', quantity: '3' },
      { metric: 'output_tokens', quantity: '1' },
    ]);
    const [perf] = await env.repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'audio_transcription', neutral: 1, errorsNoOutput: 0 });
    expect(env.dumpStubs.stored[0]!.record.response.body.type).toBe('stream');

    // Native OpenAI wire error event counts as performance failure.
    const envWireErr = createTestPipelineEnv();
    const bgWireErr: Promise<unknown>[] = [];
    await seedAudioModel(envWireErr);
    const wireErrApp = mountAudioApp(envWireErr, bgWireErr);
    await withUpstreamHandlers({
      custom: {
        openaiAudioTranscriptions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIAudioTranscriptionStreamItem, OperationStreamError>>(scope, () => (async function* () {
            const errorEvent: OpenAIAudioTranscriptionStreamItem['event'] = {
              type: 'error',
              error: { code: 'vendor_failure', message: 'wire boom' },
            };
            yield ok({ frame: sseFrame(JSON.stringify(errorEvent)), event: errorEvent });
          })());
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'text/event-stream']] },
              stream,
            ),
          };
        },
      },
    }, async () => {
      const wireErrRes = await wireErrApp.request('http://localhost/v1/audio/transcriptions', {
        method: 'POST',
        body: makeTranscriptionForm([['stream', 'true']]),
      });
      expect(wireErrRes.status).toBe(200);
      expect(await wireErrRes.text()).toContain('"wire boom"');
    });
    await Promise.all(bgWireErr);
    expect((await envWireErr.repo.performance.listAll())[0]!.errorsNoOutput).toBe(1);
    expect(envWireErr.dumpStubs.stored[0]!.record.meta.error).toMatchObject({ kind: 'failed' });

    // Bare string SSE error payload (`{ "error": "rate limited" }`) is also treated as an in-band error.
    const envStrErr = createTestPipelineEnv();
    const bgStrErr: Promise<unknown>[] = [];
    await seedAudioModel(envStrErr);
    const strErrApp = mountAudioApp(envStrErr, bgStrErr);
    await withUpstreamHandlers({
      custom: {
        openaiAudioTranscriptions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIAudioTranscriptionStreamItem, OperationStreamError>>(scope, () => (async function* () {
            const stringErrorEvent = { error: 'rate limited' } as unknown as OpenAIAudioTranscriptionStreamItem['event'];
            yield ok({ frame: sseFrame(JSON.stringify(stringErrorEvent)), event: stringErrorEvent });
          })());
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'text/event-stream']] },
              stream,
            ),
          };
        },
      },
    }, async () => {
      const strErrRes = await strErrApp.request('http://localhost/v1/audio/transcriptions', {
        method: 'POST',
        body: makeTranscriptionForm([['stream', 'true']]),
      });
      expect(strErrRes.status).toBe(200);
      expect(await strErrRes.text()).toContain('"rate limited"');
    });
    await Promise.all(bgStrErr);
    expect((await envStrErr.repo.performance.listAll())[0]).toMatchObject({
      operation: 'audio_transcription',
      neutral: 0,
      errorsNoOutput: 1,
    });
    expect(envStrErr.dumpStubs.stored[0]!.record.meta.error).toMatchObject({ kind: 'failed' });
  });

  it('handles terminal stream Err and catches mid-stream panics cleanly inside encode-http', async () => {
    const envErr = createTestPipelineEnv();
    const bgErr: Promise<unknown>[] = [];
    await seedAudioModel(envErr);
    const incompleteApp = mountAudioApp(envErr, bgErr);

    await withUpstreamHandlers({
      custom: {
        openaiAudioTranscriptions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIAudioTranscriptionStreamItem, OperationStreamError>>(scope, () => (async function* () {
            const delta = { type: 'transcript.text.delta', delta: 'partial' };
            yield ok({ frame: sseFrame(JSON.stringify(delta)), event: delta });
            yield err({ kind: 'incomplete', message: 'stream truncated' });
          })());
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'text/event-stream']] },
              stream,
            ),
          };
        },
      },
    }, async () => {
      const errText = await (await incompleteApp.request('http://localhost/v1/audio/transcriptions', {
        method: 'POST',
        body: makeTranscriptionForm([['stream', 'true']]),
      })).text();
      expect(errText).toContain('partial');
      expect(errText).toContain('stream truncated');
    });
    await Promise.all(bgErr);
    expect((await envErr.repo.performance.listAll())[0]!.errorsNoOutput).toBe(1);

    // Mid-stream panic inside upstream generator: caught in encode-http, logged, dump failed, cursor discarded.
    const envPanic = createTestPipelineEnv();
    const bgPanic: Promise<unknown>[] = [];
    await seedAudioModel(envPanic);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const panicApp = mountAudioApp(envPanic, bgPanic);
      await withUpstreamHandlers({
        custom: {
          openaiAudioTranscriptions: async (_req, scope) => {
            const stream = createStream<Result<OpenAIAudioTranscriptionStreamItem, OperationStreamError>>(scope, () => (async function* () {
              const delta = { type: 'transcript.text.delta', delta: 'before-panic' };
              yield ok({ frame: sseFrame(JSON.stringify(delta)), event: delta });
              throw new Error('decoder exploded mid-stream');
            })());
            return {
              'outbound.http.dialStartedAt': performance.now(),
              response: operationOk(
                { status: 200, headers: [['content-type', 'text/event-stream']] },
                stream,
              ),
            };
          },
        },
      }, async () => {
        const panicRes = await panicApp.request('http://localhost/v1/audio/transcriptions', {
          method: 'POST',
          body: makeTranscriptionForm([['stream', 'true']]),
        });
        expect(panicRes.status).toBe(200);
        const panicBody = await panicRes.text();
        expect(panicBody).toContain('before-panic');
        expect(panicBody).toContain('decoder exploded mid-stream');
      });
      await Promise.all(bgPanic);

      expect(errorSpy).toHaveBeenCalled();
      expect(envPanic.dumpStubs.stored[0]!.record.meta.error).toMatchObject({
        kind: 'failed',
        reason: 'decoder exploded mid-stream',
      });
    } finally {
      errorSpy.mockRestore();
    }

    // Pre-headers local panic returns HTTP 500 with the OpenAI internal error envelope.
    const envPrePanic = createTestPipelineEnv();
    const bgPrePanic: Promise<unknown>[] = [];
    await seedAudioModel(envPrePanic);
    const prePanicApp = mountAudioApp(envPrePanic, bgPrePanic);
    const prePanicRes = await withUpstreamHandlers({
      custom: {
        openaiAudioTranscriptions: async () => {
          throw new Error('upstream audio panic');
        },
      },
    }, () => prePanicApp.request('http://localhost/v1/audio/transcriptions', {
      method: 'POST',
      body: makeTranscriptionForm(),
    }));
    expect(prePanicRes.status).toBe(500);
    expect(await prePanicRes.json()).toMatchObject({
      error: {
        type: 'internal_error',
        message: 'upstream audio panic',
        provider_specific_fields: {
          name: 'Error',
        },
      },
    });
    await Promise.all(bgPrePanic);
  });
});

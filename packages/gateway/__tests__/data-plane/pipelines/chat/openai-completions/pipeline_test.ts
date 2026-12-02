import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../../../src/data-plane/http/serve-pipeline-http.ts';
import { createOpenAICompletionsHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-completions/http.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../../src/repo/types.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import { createStrictWaitUntil } from '../../strict-wait-until.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  type Result,
} from '@floway-dev/pipeline';
import type { ModelEndpoints, ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  decodeOpenAICompletionsStream,
  type OpenAICompletionsPayload,
  type OpenAICompletionsResult,
  type OpenAICompletionsStreamEvent,
} from '@floway-dev/protocols/openai-completions';
import {
  OPTIONAL_FLAG_IDS,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type FlagDefaults,
  type FlagId,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamPipeline,
  type UpstreamPipelines,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = '12'.repeat(32);

const buildCustomUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up-default',
  kind: 'custom',
  name: 'Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { baseUrl: 'https://custom.test', apiKey: '', endpoints: {}, ingressHeadersRules: [] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const buildApiKey = (userId: number): ApiKey => ({
  id: 'key_oai_cmpl',
  userId,
  name: 'oai-cmpl',
  key: 'sk-oai-cmpl',
  serverSecret: SERVER_SECRET,
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
  openaiResponsesRetentionSeconds: 0,
});

const ALL_FLAGS_OFF = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

const createStubPlugin = (
  kind: UpstreamKind,
  pipelines: UpstreamPipelines,
): UpstreamPlugin => ({
  kind,
  defaultFlags: ALL_FLAGS_OFF,
  pipelines,
  getModels: async () => [],
});

const createCompletionsProvider = (
  handler: (
    facts: { readonly payload: OpenAICompletionsPayload; readonly signal: AbortSignal },
    emit: {
      readonly result: (value: OpenAICompletionsResult, headers?: HttpHeaders) => {
        readonly http: HttpResponseFact;
        readonly outcome: UpstreamOutcome<'openaiCompletions'>;
      };
      readonly stream: (
        gen: (signal: AbortSignal) => AsyncGenerator<Result<OpenAICompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>, void, unknown>,
      ) => {
        readonly http: HttpResponseFact;
        readonly outcome: UpstreamOutcome<'openaiCompletions'>;
      };
      readonly error: (status: number, body: Record<string, unknown> | string, headers?: HttpHeaders) => {
        readonly http: HttpResponseFact;
        readonly outcome: UpstreamOutcome<'openaiCompletions'>;
      };
    },
  ) => Promise<{ readonly http: HttpResponseFact | null; readonly outcome: UpstreamOutcome<'openaiCompletions'> }>,
): UpstreamPipeline<'openaiCompletions'> =>
  upstreamOperationFacts<'openaiCompletions'>().compose('stub:openai-completions', {
    entry: upstreamEntrySlots<'openaiCompletions'>(),
    exit: upstreamExitSlots<'openaiCompletions'>(),
    stages: [],
    ending: upstreamOperationFacts<'openaiCompletions'>().defineStage({
      name: 'stub:openai-completions:dial',
      request: { needs: upstreamEntrySlots<'openaiCompletions'>() },
      return: { provides: upstreamExitSlots<'openaiCompletions'>() },
      execute: async (facts, scope) => await handler({ ...facts, signal: scope.signal }, {
        result: (value, headers = []) => ({
          http: { status: 200, headers, body: null, startedAt: performance.now() },
          outcome: { kind: 'result', value },
        }),
        stream: gen => ({
          http: { status: 200, headers: [], body: null, startedAt: performance.now() },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAICompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(
              producer => gen(producer.signal),
            ),
          },
        }),
        error: (status, body, headers = []) => ({
          http: { status, headers, body: null, startedAt: performance.now() },
          outcome: { kind: 'error', error: { source: 'upstream', status, headers, body } },
        }),
      }),
    }),
  });

const setupCompletionsApp = async (options: {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly models: ReadonlyArray<{
    readonly upstreamId: string;
    readonly modelId: string;
    readonly endpoints: ModelEndpoints;
    readonly enabledFlags?: readonly FlagId[];
  }>;
  readonly encode?: { readonly maxCollectionBytes?: number; readonly keepAliveIntervalMs?: number };
}) => {
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();
  const user: User = (await repo.users.getById(1))!;
  const apiKey = buildApiKey(user.id);
  await repo.apiKeys.save(apiKey);

  let sortOrder = 0;
  for (const item of options.models) {
    const model: UpstreamModel = {
      id: item.modelId,
      upstreamModelId: item.modelId,
      limits: {},
      kind: 'chat',
      endpoints: item.endpoints,
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: item.enabledFlags ?? [],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: item.upstreamId, name: item.upstreamId, sortOrder: sortOrder++ }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });
  }

  const httpPipeline = createOpenAICompletionsHttpPipeline({
    plugins: options.plugins,
    ...(options.encode !== undefined ? { encode: options.encode } : {}),
  });
  const entry = asEntry(httpPipeline);

  const bg = createStrictWaitUntil();
  const flush = (): Promise<void> => bg.drainAndExpectNoErrors();
  const takeBackgroundErrors = (): Promise<unknown[]> => bg.takeErrors();

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    await next();
  });
  app.post('/v1/completions', c => servePipelineHttp(c, {
    entry,
    panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiCompletions.panicResponse,
    plugins: options.plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
    repo,
    runtimeLocation: 'TEST',
    waitUntil: bg.waitUntil,
  }));

  return { app, repo, dumpStubs, flush, takeBackgroundErrors };
};

describe('chat/openai-completions pipeline', () => {
  it('handles scalar non-streaming result with text_completion performance operation, usage folding, and bytes-body dump', async () => {
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiCompletions: createCompletionsProvider(async (_facts, emit) => emit.result({
          id: 'cmpl-1',
          object: 'text_completion',
          created: 1,
          model: 'davinci-002',
          choices: [{ index: 0, text: 'hello world', finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 2,
            total_tokens: 12,
            prompt_tokens_details: { cached_tokens: 3 },
          },
        }, [['x-cmpl', 'ok']])),
      }),
    };

    const { app, repo, dumpStubs, flush } = await setupCompletionsApp({
      plugins,
      models: [{
        upstreamId: 'up-cmpl',
        modelId: 'davinci-002',
        endpoints: { openaiCompletions: {} },
        enabledFlags: ['usage-exclusive-cached-tokens'],
      }],
    });

    const res = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'hello' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cmpl')).toBe('ok');
    expect((await res.json() as OpenAICompletionsResult).choices[0]?.text).toBe('hello world');

    await flush();
    const usages = await repo.usage.listAll();
    expect(usages).toHaveLength(1);
    expect(tokenCountsFromUsage(usages[0]!)).toEqual({ input: 7, input_cache_read: 3, output: 2 });
    const perfs = await repo.performance.listAll();
    expect(perfs).toHaveLength(1);
    expect(perfs[0]).toMatchObject({ operation: 'text_completion', requests: 1, errorsNoOutput: 0 });
    expect(dumpStubs.stored[0]?.record.response.body.type).toBe('bytes');
  });

  it('handles streaming SSE with keepalive comment, include_usage gating, [DONE], mid-stream error/panic, abort usage retention, and stream-to-scalar collection with byte bound', async () => {
    let mode: 'stream-ok' | 'stream-err' | 'stream-panic' | 'stream-abort' | 'stream-overflow' = 'stream-ok';
    const seenPayloads: OpenAICompletionsPayload[] = [];

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiCompletions: createCompletionsProvider(async ({ payload }, emit) => {
          seenPayloads.push(payload);
          return emit.stream(async function* (signal) {
            if (mode === 'stream-overflow') {
              yield {
                ok: true,
                value: {
                  id: 'cmpl-big',
                  object: 'text_completion',
                  created: 1,
                  model: 'davinci-002',
                  choices: [{ index: 0, text: 'z'.repeat(1200), finish_reason: 'stop' }],
                },
              };
              return;
            }
            if (mode === 'stream-err') {
              yield {
                ok: true,
                value: {
                  id: 'cmpl-e',
                  object: 'text_completion',
                  created: 1,
                  model: 'davinci-002',
                  choices: [{ index: 0, text: 'partial' }],
                },
              };
              yield {
                ok: false,
                error: {
                  kind: 'protocol',
                  cause: new Error('vendor failed'),
                  event: { error: { code: 'vendor_failure', message: 'vendor failed' } },
                },
              };
              return;
            }
            if (mode === 'stream-panic') {
              yield {
                ok: true,
                value: {
                  id: 'cmpl-p',
                  object: 'text_completion',
                  created: 1,
                  model: 'davinci-002',
                  choices: [{ index: 0, text: 'before' }],
                },
              };
              throw new Error('completions panic');
            }
            if (mode === 'stream-abort') {
              yield {
                ok: true,
                value: {
                  id: 'cmpl-a',
                  object: 'text_completion',
                  created: 1,
                  model: 'davinci-002',
                  choices: [{ index: 0, text: 'part' }],
                },
              };
              yield {
                ok: true,
                value: {
                  id: 'cmpl-a',
                  object: 'text_completion',
                  created: 1,
                  model: 'davinci-002',
                  choices: [],
                  usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
                },
              };
              await new Promise<void>(resolve => {
                if (signal.aborted) { resolve(); return; }
                signal.addEventListener('abort', () => resolve(), { once: true });
              });
              yield { ok: false, error: { kind: 'protocol', cause: new Error('aborted') } };
              return;
            }

            await new Promise(resolve => setTimeout(resolve, 25));
            yield {
              ok: true,
              value: {
                id: 'cmpl-s',
                object: 'text_completion',
                created: 1,
                model: 'davinci-002',
                choices: [{ index: 0, text: 'hello' }],
              },
            };
            yield {
              ok: true,
              value: {
                id: 'cmpl-s',
                object: 'text_completion',
                created: 1,
                model: 'davinci-002',
                choices: [{ index: 0, text: ' world', finish_reason: 'stop' }],
              },
            };
            yield {
              ok: true,
              value: {
                id: 'cmpl-s',
                object: 'text_completion',
                created: 1,
                model: 'davinci-002',
                choices: [],
                usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
              },
            };
          });
        }),
      }),
    };

    const { app, repo, dumpStubs, flush, takeBackgroundErrors } = await setupCompletionsApp({
      plugins,
      models: [
        { upstreamId: 'up-cmpl', modelId: 'davinci-002', endpoints: { openaiCompletions: {} } },
        { upstreamId: 'up-chat-only', modelId: 'chat-only', endpoints: { openaiChatCompletions: {} } },
      ],
      encode: { keepAliveIntervalMs: 10, maxCollectionBytes: 1024 },
    });

    // 1. Streaming without include_usage: strips usage chunk on wire, keeps it in dump, emits keepalive comment + [DONE].
    mode = 'stream-ok';
    const resStream = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'hi', stream: true }),
    });
    expect(resStream.status).toBe(200);
    const streamText = await resStream.text();
    expect(streamText).toContain(': keepalive\n\n');
    expect(streamText).not.toContain('"usage"');
    expect(streamText).toContain('data: [DONE]\n\n');
    expect((seenPayloads[0]?.stream_options as { include_usage?: boolean } | undefined)?.include_usage).toBe(true);
    await flush();
    expect(dumpStubs.stored[0]?.record.response.body.type).toBe('stream');
    if (dumpStubs.stored[0]?.record.response.body.type === 'stream') {
      expect(dumpStubs.stored[0].record.response.body.events.some(
        e => e.frame.type === 'event' && 'usage' in (e.frame.event as Record<string, unknown>),
      )).toBe(true);
    }

    // 2. Non-streaming collecting from stream outcome: reassembles choices cleanly.
    const resCollect = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'hi' }),
    });
    expect(resCollect.status).toBe(200);
    expect((await resCollect.json() as OpenAICompletionsResult).choices[0]?.text).toBe('hello world');

    // 3. Non-streaming byte-bound overflow -> ordinary 502 (no RangeError).
    mode = 'stream-overflow';
    const resOverflow = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'big' }),
    });
    expect(resOverflow.status).toBe(502);
    expect((await resOverflow.json() as { error: { message: string } }).error.message).toContain('exceeded 1024 bytes');

    // 4. Mid-stream wire error -> preserves wire error frame verbatim, no [DONE].
    mode = 'stream-err';
    const resErr = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'err', stream: true }),
    });
    const errText = await resErr.text();
    expect(errText).toContain('"code":"vendor_failure"');
    expect(errText).not.toContain('[DONE]');

    // 5. Mid-stream panic -> emits OpenAI data-only error frame.
    await flush();
    mode = 'stream-panic';
    const resPanic = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'panic', stream: true }),
    });
    const panicText = await resPanic.text();
    expect(panicText).toContain('completions panic');
    expect(panicText).not.toContain('[DONE]');
    const panicErrors = await takeBackgroundErrors();
    expect(panicErrors.every(error => error instanceof Error && error.message.includes('completions panic'))).toBe(true);

    // 6. Mid-stream abort after usage -> retains observed usage.
    mode = 'stream-abort';
    const abortCtrl = new AbortController();
    const resAbort = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'abort', stream: true, stream_options: { include_usage: true } }),
      signal: abortCtrl.signal,
    });
    const reader = resAbort.body!.getReader();
    await reader.read();
    await reader.read();
    abortCtrl.abort('gone');
    await reader.cancel('gone');

    // 7. Filtering & parse validation: chat-only model -> 400 /completions, missing -> 404, invalid JSON -> 400.
    const resUnsupported = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'chat-only', prompt: 'hi' }),
    });
    expect(resUnsupported.status).toBe(400);
    expect((await resUnsupported.json() as { error: { message: string } }).error.message).toContain('/completions');

    const resMissing = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'nope', prompt: 'hi' }),
    });
    expect(resMissing.status).toBe(404);

    const resBadJson = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid',
    });
    expect(resBadJson.status).toBe(400);

    await flush();
    const usageRows = await repo.usage.listAll();
    // stream-ok (4/2) + stream-collect (4/2) + stream-overflow (clean upstream EOF, empty quantities) + stream-abort (5/3) = 4 requests, input 13, output 7.
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.requests).toBe(4);
    expect(tokenCountsFromUsage(usageRows[0]!)).toEqual({ input: 13, output: 7 });
  });

  it('rejects malformed non-error SSE chunks via real decoder, records dump.meta.error on Ok-delivered wire errors, and honors abort-first encoding', async () => {
    const encoder = new TextEncoder();
    const byteStream = (text: string) => (async function* () {
      yield { ok: true as const, value: encoder.encode(text) };
    })();

    let mode:
      | 'malformed-sse'
      | 'wire-error-sse'
      | 'ok-inband-error'
      | 'abort-scalar'
      | 'abort-collect' = 'malformed-sse';

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiCompletions: createCompletionsProvider(async ({ signal }, emit) => {
          if (mode === 'abort-scalar') {
            await new Promise<void>(resolve => {
              if (signal.aborted) { resolve(); return; }
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return emit.error(500, { error: { type: 'server_error', message: 'after abort' } });
          }
          if (mode === 'malformed-sse') {
            return emit.stream(async function* () {
              yield* decodeOpenAICompletionsStream<HttpStreamError>(byteStream('data: {"choices":"not-an-array","unexpected":true}\n\n'));
            });
          }
          if (mode === 'wire-error-sse') {
            return emit.stream(async function* () {
              yield* decodeOpenAICompletionsStream<HttpStreamError>(
                byteStream('data: {"error":{"type":"rate_limit_error","message":"limit"}}\n\n'),
              );
            });
          }
          if (mode === 'ok-inband-error') {
            return emit.stream(async function* () {
              yield {
                ok: true,
                value: {
                  error: { type: 'server_error', message: 'cmpl in-band fail' },
                } as unknown as OpenAICompletionsStreamEvent,
              };
            });
          }
          return emit.stream(async function* (streamSignal) {
            yield {
              ok: true,
              value: {
                id: 'cmpl-ab',
                object: 'text_completion',
                created: 1,
                model: 'davinci-002',
                choices: [{ index: 0, text: 'part' }],
              },
            };
            await new Promise<void>(resolve => {
              if (streamSignal.aborted) { resolve(); return; }
              streamSignal.addEventListener('abort', () => resolve(), { once: true });
            });
            yield { ok: false, error: { kind: 'protocol', cause: new Error('aborted collect') } };
          });
        }),
      }),
    };

    const { app, dumpStubs, flush } = await setupCompletionsApp({
      plugins,
      models: [{ upstreamId: 'up-1', modelId: 'davinci-002', endpoints: { openaiCompletions: {} } }],
    });

    // 1. Malformed non-error SSE chunk decoded by real decodeOpenAICompletionsStream -> internal_error, NOT verbatim chunk.
    mode = 'malformed-sse';
    const malformedSse = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'hi', stream: true }),
    });
    expect(malformedSse.status).toBe(200);
    const malformedSseText = await malformedSse.text();
    expect(malformedSseText).toContain('"type":"internal_error"');
    expect(malformedSseText).not.toContain('"unexpected":true');
    expect(malformedSseText).not.toContain('[DONE]');
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeTruthy();

    const malformedCollect = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'hi' }),
    });
    expect(malformedCollect.status).toBe(502);
    const malformedCollectJson = await malformedCollect.json() as { error: { type: string }; unexpected?: boolean };
    expect(malformedCollectJson.error.type).toBe('internal_error');
    expect(malformedCollectJson.unexpected).toBeUndefined();
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeTruthy();

    // 2. Real wire error chunk decoded by real decoder -> preserved verbatim.
    mode = 'wire-error-sse';
    const wireErrCollect = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'hi' }),
    });
    expect(wireErrCollect.status).toBe(502);
    expect(await wireErrCollect.json()).toEqual({ error: { type: 'rate_limit_error', message: 'limit' } });
    await flush();

    // 3. Ok-delivered in-band error event populates dump.meta.error and omits [DONE].
    mode = 'ok-inband-error';
    const okInBandRes = await app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'hi', stream: true }),
    });
    expect(okInBandRes.status).toBe(200);
    const okInBandText = await okInBandRes.text();
    expect(okInBandText).toContain('cmpl in-band fail');
    expect(okInBandText).not.toContain('[DONE]');
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toEqual({ kind: 'failed', reason: 'cmpl in-band fail' });

    // 4. Client abort on pre-header scalar error -> 499 and dump.meta.error stays null.
    mode = 'abort-scalar';
    const abortScalarCtrl = new AbortController();
    const scalarPromise = app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'hi' }),
      signal: abortScalarCtrl.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    abortScalarCtrl.abort('gone');
    expect((await scalarPromise).status).toBe(499);
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();

    // 5. Client abort during non-streaming collection -> 499 and dump.meta.error stays null.
    mode = 'abort-collect';
    const abortCollectCtrl = new AbortController();
    const collectPromise = app.request('/v1/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'davinci-002', prompt: 'hi' }),
      signal: abortCollectCtrl.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    abortCollectCtrl.abort('gone');
    expect((await collectPromise).status).toBe(499);
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();
  });
});

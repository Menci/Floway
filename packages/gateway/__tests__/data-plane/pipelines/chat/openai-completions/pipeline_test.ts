import { describe, expect, it } from 'vitest';

import { createOpenAICompletionsEntries } from '../../../../../src/data-plane/pipelines/chat/openai-completions/index.ts';
import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from '../../../../../src/data-plane/pipelines/common/index.ts';
import { serializeBufferedHttpResponseBody } from '../../../../../src/data-plane/pipelines/common/lib/http-body.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import type { InMemoryRepo } from '../../../../repo/memory.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  type makeTestUpstreamSnapshot,
} from '../../common/test-fixtures.ts';
import {
  carryResources,
  compose,
  createHostScope,
  createStream,
  defineTerminal,
  err,
  ok,
  optional,
  required,
  service,
  type CompiledPipeline,
  type HttpHeaders,
  type LogEntry,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import { serializeSseFrame, type HttpRequestBody } from '@floway-dev/protocols/common';
import type {
  OpenAICompletionsPayload,
  OpenAICompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-completions';
import {
  inboundHttpHeadersSpace,
  OPTIONAL_FLAG_IDS,
  protocolOpSpaces,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type FlagDefaults,
  type UpstreamModel,
  type UpstreamPipelineResponse,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_cmpl_1',
  kind: 'custom',
  name: 'Completions Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 40,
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

const EMPTY_DEFAULT_FLAGS = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

const makeCompletionsPlugin = (
  handler: (
    req: {
      readonly 'inbound.http.headers': HttpHeaders;
      readonly upstream: ReturnType<typeof makeTestUpstreamSnapshot>;
      readonly model: ReturnType<typeof makeTestUpstreamModel>;
      readonly payload: OpenAICompletionsPayload;
    },
    scope: StageScope<UpstreamServices>,
  ) => Promise<UpstreamPipelineResponse<'openaiCompletions'>>,
): UpstreamPlugin => ({
  kind: 'custom',
  defaultFlags: EMPTY_DEFAULT_FLAGS,
  pipelines: {
    openaiCompletions: compose({
      name: 'test:upstream:openaiCompletions',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiCompletions],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        defineTerminal({
          name: 'test:upstream:openaiCompletions',
          services: service<UpstreamServices>(),
          request: {
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModel>(),
            payload: required<OpenAICompletionsPayload>(),
            'inbound.http.headers': required<HttpHeaders>(),
          },
          response: {
            response: required<UpstreamPipelineResponse<'openaiCompletions'>['response']>(),
            'outbound.http.head': required<UpstreamPipelineResponse<'openaiCompletions'>['outbound.http.head']>(),
            'outbound.http.dialStartedAt': optional<number>(),
          },
          execute: async (req, scope) => await handler(req as never, scope),
        }),
      ],
    }),
  },
  getModels: async () => [],
});

const runHttpEntry = async (
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  services: GatewayServices,
  request: {
    readonly headers?: HttpHeaders;
    readonly body: HttpRequestBody;
  },
  options: { readonly logs?: LogEntry[] } = {},
) => {
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: p => { bg.push(p); },
    ...(options.logs !== undefined ? { onLog: logEntry => { options.logs!.push(logEntry); } } : {}),
  });
  const call = host.run(entry, {
    'inbound.http.url': 'http://localhost/v1/completions',
    'inbound.http.method': 'POST',
    'inbound.http.headers': request.headers ?? [['content-type', 'application/json']],
    'inbound.http.body': request.body,
  }, services);

  const res = await call;
  let bodyText: string;
  const body = res['inbound.http.body'];
  if (body.kind === 'sse') {
    const parts: string[] = [];
    for await (const item of host.open(body.stream)) {
      if (item.ok) parts.push(serializeSseFrame(item.value));
    }
    bodyText = parts.join('');
  } else {
    const serialized = serializeBufferedHttpResponseBody(body);
    bodyText = serialized === null ? '' : textDecoder.decode(serialized);
  }
  host.cancel(call);
  host.close();
  await Promise.allSettled(bg);
  return {
    status: res['inbound.http.head'].status,
    headers: res['inbound.http.head'].headers,
    bodyText,
  };
};

describe('chat/openai-completions flat pipeline', () => {
  it('validates requests (400), handles missing/unsupported models (404/400), and serves non-streaming JSON with billing & text_completion perf', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'davinci-002', endpoints: { openaiCompletions: {} } }),
      makeTestUpstreamModel({ id: 'chat-only', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const plugin = makeCompletionsPlugin(async () => ({
      'outbound.http.head': ok({ status: 200, headers: [['x-cmpl', 'yes']] }),
      response: ok({
        id: 'cmpl_json_1',
        object: 'text_completion',
        created: 1,
        model: 'davinci-002',
        choices: [{ index: 0, text: 'hello world', finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 4 } },
      }),
    }));

    const entries = createOpenAICompletionsEntries({ plugins: [plugin] });

    const invalidJson = await runHttpEntry(entries.generate, env.services, {
      body: { kind: 'text', text: 'not-json' },
    });
    expect(invalidJson.status).toBe(400);

    const missingModel = await runHttpEntry(entries.generate, env.services, {
      body: { kind: 'json', value: { model: 'does-not-exist', prompt: 'hi' } },
    });
    expect(missingModel.status).toBe(404);

    const unsupported = await runHttpEntry(entries.generate, env.services, {
      body: { kind: 'json', value: { model: 'chat-only', prompt: 'hi' } },
    });
    expect(unsupported.status).toBe(400);

    const okRes = await runHttpEntry(entries.generate, env.services, {
      body: { kind: 'json', value: { model: 'davinci-002', prompt: 'hi' } },
    });
    expect(okRes.status).toBe(200);
    expect(JSON.parse(okRes.bodyText)).toMatchObject({ id: 'cmpl_json_1' });

    const usage = await env.repo.usage.listAll();
    expect(usage).toHaveLength(1);
    expect(tokenCountsFromUsage(usage[0]!)).toEqual({ input: 6, input_cache_read: 4, output: 3 });

    const perf = await env.repo.performance.listAll();
    expect(perf).toHaveLength(1);
    expect(perf[0]?.operation).toBe('text_completion');
    expect(perf[0]?.errorsNoOutput).toBe(0);
  });

  it('forces include_usage upstream on streaming SSE, strips unrequested usage chunk while keeping dump frames, and tracks service_tier across chunks', async () => {
    const bg: Promise<unknown>[] = [];
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/completions', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      p => { bg.push(p); },
      true,
      undefined,
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'davinci-002', endpoints: { openaiCompletions: {} } }),
    ]);

    const observedPayloads: OpenAICompletionsPayload[] = [];
    const plugin = makeCompletionsPlugin(async (req, scope) => {
      observedPayloads.push(req.payload);
      const stream = createStream<Result<OpenAICompletionsStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
        yield ok({
          id: 'cmpl_sse_1',
          object: 'text_completion' as const,
          created: 1,
          model: 'davinci-002',
          service_tier: 'priority',
          choices: [{ index: 0, text: 'hello' }],
        } as OpenAICompletionsStreamEventEx);
        yield ok({
          id: 'cmpl_sse_1',
          object: 'text_completion' as const,
          created: 1,
          model: 'davinci-002',
          choices: [{ index: 0, text: ' world', finish_reason: 'stop' }],
        });
        yield ok({
          id: 'cmpl_sse_1',
          object: 'text_completion' as const,
          created: 1,
          model: 'davinci-002',
          choices: [],
          usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        });
      })());
      return {
        'outbound.http.head': ok({ status: 200, headers: [] }),
        response: carryResources(ok(stream), stream),
      };
    });

    const entries = createOpenAICompletionsEntries({ plugins: [plugin] });

    // Client omits stream_options.include_usage -> stripped from client SSE, preserved in dump & billing.
    const res = await runHttpEntry(entries.generate, env.services, {
      body: { kind: 'json', value: { model: 'davinci-002', prompt: 'hi', stream: true } },
    });
    expect(res.status).toBe(200);
    expect('model' in (observedPayloads[0] ?? {})).toBe(false);
    expect((observedPayloads[0]?.stream_options as { include_usage?: boolean }).include_usage).toBe(true);
    expect(res.bodyText).toContain('hello');
    expect(res.bodyText).not.toContain('"usage"');
    expect(res.bodyText).toContain('data: [DONE]');

    await dump.writeCaptured({
      status: 200,
      headers: [['content-type', 'text/event-stream']],
      rawCaptured: true,
      bytes: new Uint8Array(),
      payloadBytes: 0,
      streamError: null,
    });
    await Promise.allSettled(bg);

    const usage = await env.repo.usage.listAll();
    expect(usage).toHaveLength(1);
    expect(tokenCountsFromUsage(usage[0]!)).toEqual({ input: 7, output: 2 });

    expect(baseEnv.dumpStubs.stored).toHaveLength(1);
    const storedBody = baseEnv.dumpStubs.stored[0]!.record.response.body;
    expect(storedBody.type).toBe('stream');
    if (storedBody.type === 'stream') {
      // Usage frame is retained in the dump even though stripped from client wire.
      expect(storedBody.events.some(e => e.frame.type === 'event' && 'usage' in (e.frame.event as Record<string, unknown>))).toBe(true);
    }

    // Client opts in -> usage chunk is forwarded.
    const optedInEnv = createTestPipelineEnv({ repo: baseEnv.repo });
    const withUsage = await runHttpEntry(entries.generate, optedInEnv.services, {
      body: { kind: 'json', value: { model: 'davinci-002', prompt: 'hi', stream: true, stream_options: { include_usage: true } } },
    });
    expect(withUsage.bodyText).toContain('"prompt_tokens":7');
  });

  it('enforces foldsExclusiveCacheTokens fail-loud RangeError on both JSON and SSE paths and handles stream Err/error events', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'davinci-exclusive',
        endpoints: { openaiCompletions: {} },
        enabledFlags: ['usage-exclusive-cached-tokens'],
      }),
    ]);

    let mode: 'json-bad-flag' | 'sse-bad-flag' | 'sse-incomplete' | 'sse-native-error' = 'json-bad-flag';
    const plugin = makeCompletionsPlugin(async (_req, scope) => {
      if (mode === 'json-bad-flag') {
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({
            id: 'cmpl_bad',
            object: 'text_completion',
            created: 1,
            model: 'davinci-exclusive',
            choices: [{ index: 0, text: 'ok', finish_reason: 'stop' }],
            usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, prompt_tokens_details: { cached_tokens: 20 } },
          }),
        };
      }
      const stream = createStream<Result<OpenAICompletionsStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
        yield ok({
          id: 'cmpl_s',
          object: 'text_completion' as const,
          created: 1,
          model: 'davinci-exclusive',
          choices: [{ index: 0, text: 'part' }],
        });
        if (mode === 'sse-incomplete') {
          yield err({ kind: 'incomplete', message: 'OpenAI Completions stream ended without a [DONE] sentinel.' });
          return;
        }
        if (mode === 'sse-native-error') {
          yield ok({ error: { code: 'vendor_failure', message: 'upstream failed' } });
          return;
        }
        yield ok({
          id: 'cmpl_s',
          object: 'text_completion' as const,
          created: 1,
          model: 'davinci-exclusive',
          choices: [],
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, prompt_tokens_details: { cached_tokens: 20 } },
        });
      })());
      return {
        'outbound.http.head': ok({ status: 200, headers: [] }),
        response: carryResources(ok(stream), stream),
      };
    });

    const entries = createOpenAICompletionsEntries({ plugins: [plugin] });

    // Non-streaming: RangeError propagates out of computeUsage synchronously.
    await expect(runHttpEntry(entries.generate, env.services, {
      body: { kind: 'json', value: { model: 'davinci-exclusive', prompt: 'hi' } },
    })).rejects.toThrow(RangeError);

    // Streaming: RangeError in finish() panics stream -> caught by encode-http, logged, SSE error emitted.
    mode = 'sse-bad-flag';
    const logs: LogEntry[] = [];
    const ssePanic = await runHttpEntry(entries.generate, env.services, {
      body: { kind: 'json', value: { model: 'davinci-exclusive', prompt: 'hi', stream: true } },
    }, { logs });
    expect(ssePanic.status).toBe(200);
    expect(ssePanic.bodyText).toContain('usage-exclusive-cached-tokens is enabled');
    expect(logs.some(entry => entry.level === 'error')).toBe(true);

    // Premature EOF Err -> emits OpenAI SSE error frame without [DONE].
    mode = 'sse-incomplete';
    const incomplete = await runHttpEntry(entries.generate, env.services, {
      body: { kind: 'json', value: { model: 'davinci-exclusive', prompt: 'hi', stream: true } },
    });
    expect(incomplete.bodyText).toContain('without a [DONE] sentinel');
    expect(incomplete.bodyText).not.toContain('data: [DONE]');

    // Native in-band error event -> forwarded verbatim without [DONE].
    mode = 'sse-native-error';
    const nativeErr = await runHttpEntry(entries.generate, env.services, {
      body: { kind: 'json', value: { model: 'davinci-exclusive', prompt: 'hi', stream: true } },
    });
    expect(nativeErr.bodyText).toContain('"vendor_failure"');
    expect(nativeErr.bodyText).not.toContain('data: [DONE]');

    const panicResp = entries.panicResponse(new Error('completions panic'));
    expect(panicResp.status).toBe(502);
  });
});

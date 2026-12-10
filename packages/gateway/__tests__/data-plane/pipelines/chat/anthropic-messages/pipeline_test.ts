import { describe, expect, it, vi } from 'vitest';

import {
  createAnthropicMessagesBody,
  createAnthropicMessagesEntries,
} from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/index.ts';
import {
  encodeWebSearchCitationPayload,
  encodeWebSearchResultPayload,
} from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/lib/web-search-shim.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../../../../../src/data-plane/pipelines/chat/common/index.ts';
import { createOpenAIChatCompletionsBody } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/index.ts';
import {
  gatewayBodySpace,
  protocolErrorResponse,
  type GatewayCoreResponse,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../../../src/data-plane/pipelines/common/index.ts';
import { serializeBufferedHttpResponseBody } from '../../../../../src/data-plane/pipelines/common/lib/http-body.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../../../src/data-plane/shared/sse.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import type { InMemoryRepo } from '../../../../repo/memory.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
} from '../../common/test-fixtures.ts';
import {
  carryResources,
  compose,
  createHostScope,
  createStream,
  defineTerminal,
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
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { serializeSseFrame, type HttpRequestBody } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  inboundHttpHeadersSpace,
  OPTIONAL_FLAG_IDS,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type FlagDefaults,
  type UpstreamModel,
  type UpstreamOpMap,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamPipelineRequest,
  type UpstreamPipelineResponse,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();
const jsonBody = (value: unknown): HttpRequestBody => ({ kind: 'json', value });

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_anth_1',
  kind: 'custom',
  name: 'Anthropic Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 200,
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

const stubUnreachableGeminiBody = (): ChatBodyPipeline<'geminiGenerateContent'> =>
  compose({
    name: 'test:stub-peer:geminiGenerateContent',
    spaces: [gatewayBodySpace, protocolOpSpaces.geminiGenerateContent],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      defineTerminal({
        name: 'test:stub-peer:geminiGenerateContent',
        response: {
          response: required<GatewayCoreResponse<'geminiGenerateContent'>['response']>(),
          'outbound.http.head': required<GatewayCoreResponse<'geminiGenerateContent'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async () => {
          throw new Error('Unexpected call to stub peer geminiGenerateContent');
        },
      }),
    ],
  });

const stubUnreachableOpenAIChatBody = (): ChatBodyPipeline<'openaiChatCompletions'> =>
  compose({
    name: 'test:stub-peer:openaiChatCompletions',
    spaces: [gatewayBodySpace, protocolOpSpaces.openaiChatCompletions],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      defineTerminal({
        name: 'test:stub-peer:openaiChatCompletions',
        response: {
          response: required<GatewayCoreResponse<'openaiChatCompletions'>['response']>(),
          'outbound.http.head': required<GatewayCoreResponse<'openaiChatCompletions'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async () => {
          throw new Error('Unexpected call to stub peer openaiChatCompletions');
        },
      }),
    ],
  });

const stubUnreachableOpenAIResponsesBody = (): ChatBodyPipeline<'openaiResponses'> =>
  compose({
    name: 'test:stub-peer:openaiResponses',
    spaces: [gatewayBodySpace, protocolOpSpaces.openaiResponses],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      defineTerminal({
        name: 'test:stub-peer:openaiResponses',
        response: {
          response: required<GatewayCoreResponse<'openaiResponses'>['response']>(),
          'outbound.http.head': required<GatewayCoreResponse<'openaiResponses'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async () => {
          throw new Error('Unexpected call to stub peer openaiResponses');
        },
      }),
    ],
  });

const makeStubPeerBodies = (overrides: Partial<ChatPeerBodies> = {}): ChatPeerBodies => ({
  anthropicMessages: () => { throw new Error('self peer should not be called'); },
  geminiGenerateContent: overrides.geminiGenerateContent ?? stubUnreachableGeminiBody,
  openaiChatCompletions: overrides.openaiChatCompletions ?? stubUnreachableOpenAIChatBody,
  openaiResponses: overrides.openaiResponses ?? stubUnreachableOpenAIResponsesBody,
});

const makeAnthropicEvents = (
  text = 'hello',
  overrides: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheRead?: number;
    readonly cache5m?: number;
    readonly cache1h?: number;
    readonly speed?: 'fast' | 'standard';
  } = {},
): readonly AnthropicMessagesStreamEventEx[] => [
  {
    type: 'message_start',
    message: {
      id: 'msg_test_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4',
      content: [],
      stop_reason: null,
      stop_details: null,
      container: null,
      diagnostics: null,
      stop_sequence: null,
      usage: {
        input_tokens: overrides.inputTokens ?? 10,
        output_tokens: 0,
        cache_read_input_tokens: overrides.cacheRead ?? null,
        cache_creation_input_tokens: (overrides.cache5m ?? 0) + (overrides.cache1h ?? 0) || null,
        cache_creation: overrides.cache5m !== undefined || overrides.cache1h !== undefined
          ? {
              ephemeral_5m_input_tokens: overrides.cache5m ?? 0,
              ephemeral_1h_input_tokens: overrides.cache1h ?? 0,
            }
          : null,
        inference_geo: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
        ...(overrides.speed !== undefined ? { speed: overrides.speed } : {}),
      },
    },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null },
    usage: {
      input_tokens: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      output_tokens_details: null,
      server_tool_use: null,
      output_tokens: overrides.outputTokens ?? 4,
    },
  },
  { type: 'message_stop' },
];

const EMPTY_DEFAULT_FLAGS = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

const makePlugin = (
  kind: UpstreamPlugin['kind'],
  pipelines: UpstreamPipelineMap,
): UpstreamPlugin => ({
  kind,
  defaultFlags: EMPTY_DEFAULT_FLAGS,
  pipelines,
  getModels: async () => [],
});

const makeAnthropicUpstreamTerminal = <Op extends 'anthropicMessages' | 'anthropicMessagesCountTokens'>(
  op: Op,
  handler: (
    req: UpstreamPipelineRequest<Op>,
    scope: StageScope<UpstreamServices>,
  ) => Promise<UpstreamPipelineResponse<Op>>,
) => defineTerminal({
  name: `test:upstream:${op}`,
  services: service<UpstreamServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<UpstreamOpMap[Op]['request']['payload']>(),
    anthropicBeta: required<readonly string[]>(),
    'inbound.http.headers': required<HttpHeaders>(),
  },
  response: {
    response: required<UpstreamPipelineResponse<Op>['response']>(),
    'outbound.http.head': required<UpstreamPipelineResponse<Op>['outbound.http.head']>(),
    'outbound.http.dialStartedAt': optional<number>(),
  },
  execute: async (req, scope) => await handler(req, scope),
});

const makeStandardUpstreamTerminal = <Op extends 'geminiGenerateContentCountTokens' | 'openaiChatCompletions'>(
  op: Op,
  handler: (
    req: {
      readonly 'inbound.http.headers': HttpHeaders;
      readonly upstream: UpstreamSnapshot;
      readonly model: UpstreamModel;
      readonly payload: UpstreamOpMap[Op]['request']['payload'];
    },
    scope: StageScope<UpstreamServices>,
  ) => Promise<UpstreamPipelineResponse<Op>>,
) => defineTerminal({
  name: `test:upstream:${op}`,
  services: service<UpstreamServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<UpstreamOpMap[Op]['request']['payload']>(),
    'inbound.http.headers': required<HttpHeaders>(),
  },
  response: {
    response: required<UpstreamPipelineResponse<Op>['response']>(),
    'outbound.http.head': required<UpstreamPipelineResponse<Op>['outbound.http.head']>(),
    'outbound.http.dialStartedAt': optional<number>(),
  },
  execute: async (req, scope) => await handler(req, scope),
});

const upstreamStagePipelines = {
  anthropicMessages: (
    handler: (
      req: UpstreamPipelineRequest<'anthropicMessages'>,
      scope: StageScope<UpstreamServices>,
    ) => Promise<UpstreamPipelineResponse<'anthropicMessages'>>,
  ): UpstreamPipeline<'anthropicMessages', UpstreamServices> =>
    compose({
      name: 'test:upstream:anthropicMessages',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.anthropicMessages],
      request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [makeAnthropicUpstreamTerminal('anthropicMessages', handler)],
    }),
  anthropicMessagesCountTokens: (
    handler: (
      req: UpstreamPipelineRequest<'anthropicMessagesCountTokens'>,
      scope: StageScope<UpstreamServices>,
    ) => Promise<UpstreamPipelineResponse<'anthropicMessagesCountTokens'>>,
  ): UpstreamPipeline<'anthropicMessagesCountTokens', UpstreamServices> =>
    compose({
      name: 'test:upstream:anthropicMessagesCountTokens',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [makeAnthropicUpstreamTerminal('anthropicMessagesCountTokens', handler)],
    }),
  geminiGenerateContentCountTokens: (
    handler: (
      req: UpstreamPipelineRequest<'geminiGenerateContentCountTokens'>,
      scope: StageScope<UpstreamServices>,
    ) => Promise<UpstreamPipelineResponse<'geminiGenerateContentCountTokens'>>,
  ): UpstreamPipeline<'geminiGenerateContentCountTokens', UpstreamServices> =>
    compose({
      name: 'test:upstream:geminiGenerateContentCountTokens',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.geminiGenerateContentCountTokens],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [makeStandardUpstreamTerminal('geminiGenerateContentCountTokens', handler)],
    }),
  openaiChatCompletions: (
    handler: (
      req: UpstreamPipelineRequest<'openaiChatCompletions'>,
      scope: StageScope<UpstreamServices>,
    ) => Promise<UpstreamPipelineResponse<'openaiChatCompletions'>>,
  ): UpstreamPipeline<'openaiChatCompletions', UpstreamServices> =>
    compose({
      name: 'test:upstream:openaiChatCompletions',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiChatCompletions],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [makeStandardUpstreamTerminal('openaiChatCompletions', handler)],
    }),
};

const runHttpEntry = async (
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  services: GatewayServices,
  request: {
    readonly url?: string;
    readonly method?: string;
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
    'inbound.http.url': request.url ?? 'http://localhost/v1/messages',
    'inbound.http.method': request.method ?? 'POST',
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
    bodyText = textDecoder.decode(serializeBufferedHttpResponseBody(body) ?? new Uint8Array(0));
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

describe('chat/anthropic-messages pipeline', () => {
  it('rejects body anthropic_beta / malformed JSON with 400 and strips anthropic-beta header into payload', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    let observedBeta: readonly string[] | undefined;
    let observedHeaders: HttpHeaders | undefined;
    let observedPayload: AnthropicMessagesPayload | undefined;
    const plugin = makePlugin('custom', {
      anthropicMessages: upstreamStagePipelines.anthropicMessages(async (req, scope) => {
        observedPayload = req.payload as AnthropicMessagesPayload;
        observedBeta = req.anthropicBeta;
        observedHeaders = req['inbound.http.headers'];
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          for (const event of makeAnthropicEvents('ok')) yield ok(event);
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const betaRes = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 16, anthropic_beta: ['foo'], messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(betaRes.status).toBe(400);
    expect(JSON.parse(betaRes.bodyText)).toMatchObject({ error: { type: 'invalid_request_error', param: 'anthropic_beta' } });

    const invalidRes = await runHttpEntry(entries.generate, env.services, {
      body: { kind: 'text', text: '{not-json' },
    });
    expect(invalidRes.status).toBe(400);

    const okRes = await runHttpEntry(entries.generate, env.services, {
      headers: [['content-type', 'application/json'], ['anthropic-beta', 'interleaved-thinking-2025-05-14, fast-mode-2026-02-01']],
      body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(okRes.status).toBe(200);
    expect(observedBeta).toEqual(['interleaved-thinking-2025-05-14', 'fast-mode-2026-02-01']);
    expect(observedHeaders?.some(([name]) => name.toLowerCase() === 'anthropic-beta')).toBe(false);
    expect('model' in (observedPayload as unknown as Record<string, unknown>)).toBe(false);
    expect(JSON.parse(okRes.bodyText)).toMatchObject({ role: 'assistant', stop_reason: 'end_turn' });
  });

  it('short-circuits Claude Code one-token probe in-place with zero upstream calls, zero billing, and zero perf rows', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    const upstreamCalled = vi.fn();
    const plugin = makePlugin('custom', {
      anthropicMessages: upstreamStagePipelines.anthropicMessages(async () => {
        upstreamCalled();
        throw new Error('probe must never dial upstream');
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const res = await runHttpEntry(entries.generate, env.services, {
      headers: [['content-type', 'application/json'], ['user-agent', 'claude-cli/2.1.226 (external, cli)']],
      body: jsonBody({
        model: 'claude-sonnet-4',
        max_tokens: 1,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      }),
    });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.bodyText)).toMatchObject({
      model: 'claude-sonnet-4',
      stop_reason: 'max_tokens',
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(upstreamCalled).not.toHaveBeenCalled();
    expect(await env.repo.usage.listAll()).toHaveLength(0);
    expect(await env.repo.performance.listAll()).toHaveLength(0);
  });

  it('meters split 5m/1h cache write buckets, stamps TTFT, and maps in-stream error event status in non-streaming mode', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    let mode: 'ok' | 'in-stream-error' = 'ok';
    const plugin = makePlugin('custom', {
      anthropicMessages: upstreamStagePipelines.anthropicMessages(async (_req, scope) => {
        const dialStartedAt = performance.now();
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          if (mode === 'in-stream-error') {
            yield ok({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } });
            return;
          }
          for (const event of makeAnthropicEvents('cached', {
            inputTokens: 12,
            outputTokens: 6,
            cacheRead: 100,
            cache5m: 30,
            cache1h: 20,
            speed: 'fast',
          })) yield ok(event);
        })());
        return {
          'outbound.http.dialStartedAt': dialStartedAt,
          'outbound.http.head': ok({ status: 200, headers: [['x-request-id', 'req_1']] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const okRes = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(okRes.status).toBe(200);
    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(tokenCountsFromUsage(usageRows[0]!)).toEqual({
      input: 12,
      input_cache_read: 100,
      input_cache_write: 30,
      input_cache_write_1h: 20,
      output: 6,
    });
    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]?.errorsNoOutput).toBe(0);

    mode = 'in-stream-error';
    const errRes = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(errRes.status).toBe(529);
    expect(JSON.parse(errRes.bodyText)).toEqual({
      type: 'error',
      error: { type: 'overloaded_error', message: 'busy' },
    });
  });

  it('catches mid-stream panics in SSE encoder, enforces stream completeness, and exposes 502 panicResponse', async () => {
    const baseEnv = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/messages', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      p => { bg.push(p); },
      true,
      undefined,
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    let scenario: 'panic' | 'truncated' = 'panic';
    const plugin = makePlugin('custom', {
      anthropicMessages: upstreamStagePipelines.anthropicMessages(async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok(makeAnthropicEvents()[0]!);
          if (scenario === 'panic') {
            throw new Error('mid-stream boom');
          }
          // truncated: ends without message_stop
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const logs: LogEntry[] = [];
    const panicRes = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    }, { logs });
    expect(panicRes.status).toBe(200);
    expect(panicRes.bodyText).toContain('event: message_start');
    expect(panicRes.bodyText).toContain('event: error');
    expect(panicRes.bodyText).toContain('mid-stream boom');
    expect(logs.some(entry => entry.level === 'error')).toBe(true);

    scenario = 'truncated';
    const truncRes = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(truncRes.status).toBe(200);
    expect(truncRes.bodyText).toContain('event: error');
    expect(truncRes.bodyText).toContain('message_stop');

    const preHeaderPanic = entries.panicResponse(new Error('pre-header crash'));
    expect(preHeaderPanic.status).toBe(502);
    expect(await preHeaderPanic.json()).toMatchObject({ type: 'error', error: { message: 'pre-header crash' } });
    await Promise.allSettled(bg);
  });

  it('executes web-search-shim via services.localWebSearch, emits pause_turn, and handles replay + shaping flags', async () => {
    const searchCalls: string[] = [];
    const env = createTestPipelineEnv();
    const customServices = {
      ...env.services,
      localWebSearch: {
        ...env.services.localWebSearch,
        resolveBackend: async () => ({
          type: 'enabled' as const,
          backend: 'tavily' as const,
          impl: {
            search: async () => ({ type: 'ok' as const, results: [] }),
            fetchPage: async () => ({ type: 'error' as const, errorCode: 'unavailable' as const }),
          },
        }),
        search: async (opts: { readonly request: { readonly query: string } }) => {
          searchCalls.push(opts.request.query);
          return {
            type: 'ok' as const,
            results: [{
              source: 'https://floway.example/docs',
              title: 'Floway Docs',
              pageAge: '2026-12-01',
              content: [{ type: 'text' as const, text: 'Floway pipeline documentation' }],
            }],
          };
        },
      },
    };

    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'claude-sonnet-4',
        endpoints: { anthropicMessages: {} },
        enabledFlags: [
          'anthropic-messages-web-search-shim',
          'strip-billing-attribution',
          'disable-reasoning-on-forced-tool-choice',
          'rewrite-mid-conv-system-to-user',
        ],
      }),
    ]);

    let observedUpstreamPayload: AnthropicMessagesPayload | undefined;
    let observedUpstreamBeta: readonly string[] | undefined;
    const plugin = makePlugin('custom', {
      anthropicMessages: upstreamStagePipelines.anthropicMessages(async (req, scope) => {
        observedUpstreamPayload = req.payload as AnthropicMessagesPayload;
        observedUpstreamBeta = req.anthropicBeta;
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok(makeAnthropicEvents()[0]!);
          yield ok({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'toolu_ws_1', name: 'web_search', input: {} },
          });
          yield ok({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"query":"floway v11"}' },
          });
          yield ok({ type: 'content_block_stop', index: 0 });
          yield ok({
            type: 'message_delta',
            delta: { container: null, stop_reason: 'tool_use', stop_details: null, stop_sequence: null },
            usage: { input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens_details: null, server_tool_use: null, output_tokens: 5 },
          });
          yield ok({ type: 'message_stop' });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const res = await runHttpEntry(entries.generate, customServices, {
      headers: [['content-type', 'application/json'], ['anthropic-beta', 'claude-code-20250219,fast-mode-2026-02-01']],
      body: jsonBody({
        model: 'claude-sonnet-4',
        max_tokens: 64,
        system: 'x-anthropic-billing-header: cch=abcdef12;\nReal system prompt',
        tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 2 }],
        tool_choice: { type: 'any' },
        thinking: { type: 'enabled', budget_tokens: 1024 },
        messages: [
          { role: 'user', content: 'search docs' },
          { role: 'system', content: 'mid-conv system' },
          {
            role: 'assistant',
            content: [
              { type: 'server_tool_use', id: 'srvtoolu_old', name: 'web_search', input: { query: 'old' } },
              {
                type: 'web_search_tool_result',
                tool_use_id: 'srvtoolu_old',
                content: [{
                  type: 'web_search_result',
                  url: 'https://old.example',
                  title: 'Old',
                  encrypted_content: encodeWebSearchResultPayload({ content: [{ type: 'text', text: 'old' }] }),
                }],
              },
              {
                type: 'text',
                text: 'cited',
                citations: [{
                  type: 'web_search_result_location',
                  url: 'https://old.example',
                  title: 'Old',
                  encrypted_index: encodeWebSearchCitationPayload({ search_result_index: 0, start_block_index: 0, end_block_index: 0 }),
                  cited_text: 'old',
                }],
              },
            ],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(searchCalls).toEqual(['floway v11']);
    // Billing attribution stripped, beta stripped, thinking disabled on forced tool_choice, mid-conv system rewritten
    expect(observedUpstreamBeta).toEqual(['fast-mode-2026-02-01']);
    expect(observedUpstreamPayload?.system).toBe('Real system prompt');
    expect(observedUpstreamPayload?.thinking).toEqual({ type: 'disabled' });
    expect(observedUpstreamPayload?.messages[1]?.role).toBe('user');
    expect((observedUpstreamPayload?.tools?.[0] as { input_schema?: unknown }).input_schema).toBeDefined();

    const resultBody = JSON.parse(res.bodyText) as {
      stop_reason: string;
      usage: { server_tool_use?: { web_search_requests: number } };
      content: Array<{ type: string }>;
    };
    expect(resultBody.stop_reason).toBe('pause_turn');
    expect(resultBody.usage.server_tool_use?.web_search_requests).toBe(1);
    expect(resultBody.content.some(b => b.type === 'server_tool_use')).toBe(true);
    expect(resultBody.content.some(b => b.type === 'web_search_tool_result')).toBe(true);
  });

  it('routes count_tokens natively and via Gemini translation without billing usage rows', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_native', sortOrder: 0 }), [
      makeTestUpstreamModel({ id: 'claude-native', endpoints: { anthropicMessages: {} } }),
    ]);
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gemini', sortOrder: 1 }), [
      makeTestUpstreamModel({ id: 'gemini-only', endpoints: { geminiGenerateContent: {} } }),
    ]);

    const plugin = makePlugin('custom', {
      anthropicMessagesCountTokens: upstreamStagePipelines.anthropicMessagesCountTokens(async () => ({
        'outbound.http.head': ok({ status: 200, headers: [['x-count', 'native']] }),
        response: ok({ input_tokens: 42 }),
      })),
      geminiGenerateContentCountTokens: upstreamStagePipelines.geminiGenerateContentCountTokens(async () => ({
        'outbound.http.head': ok({ status: 200, headers: [] }),
        response: ok({ totalTokens: 77 }),
      })),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const nativeRes = await runHttpEntry(entries.countTokens, env.services, {
      url: 'http://localhost/v1/messages/count_tokens',
      body: jsonBody({ model: 'claude-native', messages: [{ role: 'user', content: 'hello' }] }),
    });
    expect(nativeRes.status).toBe(200);
    expect(JSON.parse(nativeRes.bodyText)).toEqual({ input_tokens: 42 });

    const translatedRes = await runHttpEntry(entries.countTokens, env.services, {
      url: 'http://localhost/v1/messages/count_tokens',
      body: jsonBody({ model: 'gemini-only', messages: [{ role: 'user', content: 'hello' }] }),
    });
    expect(translatedRes.status).toBe(200);
    expect(JSON.parse(translatedRes.bodyText)).toEqual({ input_tokens: 77 });

    // Non-billable: zero usage rows recorded; performance rows recorded with operation: 'chat'.
    expect(await env.repo.usage.listAll()).toHaveLength(0);
    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(2);
  });

  it('translates Anthropic Messages through OpenAI Chat Completions peer body with affinity & serialization', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_chat_only' }), [
      makeTestUpstreamModel({ id: 'gpt-via-anth', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const plugin = makePlugin('custom', {
      openaiChatCompletions: upstreamStagePipelines.openaiChatCompletions(async (_req, scope) => {
        const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({
            id: 'chatcmpl_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-via-anth',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'translated reply' }, finish_reason: null }],
          });
          yield ok({
            id: 'chatcmpl_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-via-anth',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          });
          yield ok({
            id: 'chatcmpl_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-via-anth',
            choices: [],
            usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
          });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const bodies = {} as {
      anthropic: ChatBodyPipeline<'anthropicMessages'>;
      chat: ChatBodyPipeline<'openaiChatCompletions'>;
    };
    const peerBodies: ChatPeerBodies = {
      anthropicMessages: () => bodies.anthropic,
      openaiChatCompletions: () => bodies.chat,
      geminiGenerateContent: stubUnreachableGeminiBody,
      openaiResponses: stubUnreachableOpenAIResponsesBody,
    };
    bodies.anthropic = createAnthropicMessagesBody({ plugins: [plugin], peerBodies });
    bodies.chat = createOpenAIChatCompletionsBody({ plugins: [plugin], peerBodies });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies,
      body: bodies.anthropic,
    });

    const res = await runHttpEntry(entries.generate, env.services, {
      headers: [['content-type', 'application/json'], ['user-agent', 'ai-sdk-anthropic/4.0.71']],
      body: jsonBody({ model: 'gpt-via-anth', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.bodyText) as { content: Array<{ type: string; text?: string }> };
    expect(body.content.some(b => b.type === 'text' && b.text === 'translated reply')).toBe(true);
    // Usage billed once in the target OpenAI Chat Completions egress.
    const usage = await env.repo.usage.listAll();
    expect(usage).toHaveLength(1);
    expect(tokenCountsFromUsage(usage[0]!)).toEqual({ input: 8, output: 3 });
  });

  it('fails over on pre-stream upstream error and honors affinity preference on replay', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_a', sortOrder: 0 }), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_b', sortOrder: 1 }), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    const dialed: string[] = [];
    let failFirst = true;
    const plugin = makePlugin('custom', {
      anthropicMessages: upstreamStagePipelines.anthropicMessages(async (req, scope) => {
        dialed.push(req.upstream.id);
        if (failFirst && req.upstream.id === 'up_a') {
          return protocolErrorResponse(
            503,
            { type: 'error', error: { type: 'overloaded_error', message: 'retry' } },
            [['retry-after', '5']],
          );
        }
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok(makeAnthropicEvents()[0]!);
          yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
          yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reasoned' } });
          yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: `sig_${req.upstream.id}` } });
          yield ok({ type: 'content_block_stop', index: 0 });
          yield ok({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: null } });
          yield ok({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `from ${req.upstream.id}` } });
          yield ok({ type: 'content_block_stop', index: 1 });
          yield ok(makeAnthropicEvents()[4]!);
          yield ok({ type: 'message_stop' });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const turn1 = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, messages: [{ role: 'user', content: 'turn 1' }] }),
    });
    expect(turn1.status).toBe(200);
    expect(dialed).toEqual(['up_a', 'up_b']);
    const assistantMsg = JSON.parse(turn1.bodyText) as { content: unknown[] };

    // Turn 2 carries affinity stamped for up_b: should dial up_b FIRST even though up_a has lower sortOrder.
    failFirst = false;
    dialed.length = 0;
    const turn2 = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({
        model: 'claude-sonnet-4',
        max_tokens: 64,
        messages: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: assistantMsg.content },
          { role: 'user', content: 'turn 2' },
        ],
      }),
    });
    expect(turn2.status).toBe(200);
    expect(dialed).toEqual(['up_b']);
  });

  it('serializes interleaved content blocks for ai-sdk-anthropic/4.0.71 and emits ping keepalive on idle streams', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    let markStreamPulled!: () => void;
    const streamPulled = new Promise<void>(resolve => { markStreamPulled = resolve; });
    let releaseStream!: () => void;
    const streamGate = new Promise<void>(resolve => { releaseStream = resolve; });

    const plugin = makePlugin('custom', {
      anthropicMessages: upstreamStagePipelines.anthropicMessages(async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          markStreamPulled();
          await streamGate;
          yield ok(makeAnthropicEvents()[0]!);
          yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } });
          yield ok({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: null } });
          yield ok({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'second' } });
          yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'first' } });
          yield ok({ type: 'content_block_stop', index: 0 });
          yield ok({ type: 'content_block_stop', index: 1 });
          yield ok(makeAnthropicEvents()[4]!);
          yield ok({ type: 'message_stop' });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    vi.useFakeTimers();
    try {
      const resPromise = runHttpEntry(entries.generate, env.services, {
        headers: [['content-type', 'application/json'], ['user-agent', 'ai-sdk-anthropic/4.0.71']],
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      await streamPulled;
      await vi.advanceTimersByTimeAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
      releaseStream();
      const res = await resPromise;
      expect(res.status).toBe(200);
      expect(res.bodyText).toContain('event: ping');
      const firstStop = res.bodyText.indexOf('"text":"first"');
      const secondDelta = res.bodyText.indexOf('"text":"second"');
      expect(firstStop).toBeGreaterThan(-1);
      expect(secondDelta).toBeGreaterThan(firstStop);
    } finally {
      vi.useRealTimers();
    }
  });
});

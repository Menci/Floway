import { describe, expect, it, vi } from 'vitest';

import {
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../../../../../src/data-plane/pipelines/chat/common/index.ts';
import {
  createGeminiGenerateContentBody,
  createGeminiGenerateContentEntries,
} from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/index.ts';
import {
  stripSafetySettingsFromPayload,
  stripUnsupportedPartFieldsFromPayload,
  stripUnsupportedToolsFromPayload,
} from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/lib/shape.ts';
import { createOpenAIChatCompletionsBody } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/index.ts';
import {
  gatewayBodySpace,
  type GatewayCoreResponse,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../../../src/data-plane/pipelines/common/index.ts';
import { serializeBufferedHttpResponseBody } from '../../../../../src/data-plane/pipelines/common/lib/http-body.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../../../src/data-plane/shared/sse.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import type { InMemoryRepo } from '../../../../repo/memory.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  createTestPipelineEnv,
  makeTestUpstreamModel,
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
import {
  serializeSseFrame,
  type HttpRequestBody,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  createDecodeProtocolResponseStage,
  inboundHttpHeadersSpace,
  OPTIONAL_FLAG_IDS,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type FlagDefaults,
  type HttpResponseBody,
  type HttpResponseHead,
  type HttpTransportFailure,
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
  id: 'up_gem_1',
  kind: 'custom',
  name: 'Gemini Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 160,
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

const stubUnreachableAnthropicBody = (): ChatBodyPipeline<'anthropicMessages'> =>
  compose({
    name: 'test:stub-peer:anthropicMessages',
    spaces: [gatewayBodySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      defineTerminal({
        name: 'test:stub-peer:anthropicMessages',
        response: {
          response: required<GatewayCoreResponse<'anthropicMessages'>['response']>(),
          'outbound.http.head': required<GatewayCoreResponse<'anthropicMessages'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async () => {
          throw new Error('Unexpected call to stub peer anthropicMessages');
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
  geminiGenerateContent: () => { throw new Error('self peer should not be called'); },
  anthropicMessages: overrides.anthropicMessages ?? stubUnreachableAnthropicBody,
  openaiChatCompletions: overrides.openaiChatCompletions ?? stubUnreachableOpenAIChatBody,
  openaiResponses: overrides.openaiResponses ?? stubUnreachableOpenAIResponsesBody,
});

const EMPTY_DEFAULT_FLAGS = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

const makePlugin = (kind: UpstreamPlugin['kind'], pipelines: UpstreamPipelineMap): UpstreamPlugin => ({
  kind,
  defaultFlags: EMPTY_DEFAULT_FLAGS,
  pipelines,
  getModels: async () => [],
});

const makeStandardUpstreamTerminal = <
  Op extends 'geminiGenerateContent' | 'geminiGenerateContentCountTokens' | 'openaiChatCompletions',
>(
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
  geminiGenerateContent: (
    handler: (
      req: UpstreamPipelineRequest<'geminiGenerateContent'>,
      scope: StageScope<UpstreamServices>,
    ) => Promise<UpstreamPipelineResponse<'geminiGenerateContent'>>,
  ): UpstreamPipeline<'geminiGenerateContent', UpstreamServices> =>
    compose({
      name: 'test:upstream:geminiGenerateContent',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.geminiGenerateContent],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [makeStandardUpstreamTerminal('geminiGenerateContent', handler)],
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
      stages: [
        defineTerminal({
          name: 'test:upstream:anthropicMessagesCountTokens',
          services: service<UpstreamServices>(),
          request: {
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModel>(),
            payload: required<UpstreamOpMap['anthropicMessagesCountTokens']['request']['payload']>(),
            anthropicBeta: required<readonly string[]>(),
            'inbound.http.headers': required<HttpHeaders>(),
          },
          response: {
            response: required<UpstreamPipelineResponse<'anthropicMessagesCountTokens'>['response']>(),
            'outbound.http.head': required<UpstreamPipelineResponse<'anthropicMessagesCountTokens'>['outbound.http.head']>(),
            'outbound.http.dialStartedAt': optional<number>(),
          },
          execute: async (req, scope) => await handler(req, scope),
        }),
      ],
    }),
};

const runHttpEntry = async (
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  services: GatewayServices,
  request: {
    readonly url: string;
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
    'inbound.http.url': request.url,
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

describe('chat/gemini-generate-content pipeline', () => {
  it('routes :generateContent, :streamGenerateContent, :countTokens, strips models/ prefix, and returns 404/400/500 RPC envelopes', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);

    let observedGeneratePayload: GeminiGenerateContentPayload | undefined;
    let observedCountPayload: GeminiGenerateContentPayload | undefined;
    const plugin = makePlugin('custom', {
      geminiGenerateContent: upstreamStagePipelines.geminiGenerateContent(async (req, scope) => {
        observedGeneratePayload = req.payload;
        const stream = createStream<Result<GeminiGenerateContentStreamEvent, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({
            candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello ' }] } }],
          });
          yield ok({
            candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Gemini' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 4, thoughtsTokenCount: 3, cachedContentTokenCount: 5, totalTokenCount: 22 },
          });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [['x-goog-request-id', 'r_gem_1']] }),
          response: carryResources(ok(stream), stream),
        };
      }),
      geminiGenerateContentCountTokens: upstreamStagePipelines.geminiGenerateContentCountTokens(async req => {
        observedCountPayload = req.payload;
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({ totalTokens: 19 }),
        };
      }),
    });

    const entries = createGeminiGenerateContentEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    // Unknown action -> 404 Google RPC
    const unknownRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:bogusAction',
      body: jsonBody({ contents: [] }),
    });
    expect(unknownRes.status).toBe(404);
    expect(JSON.parse(unknownRes.bodyText)).toMatchObject({ error: { code: 404, status: 'NOT_FOUND' } });

    // Malformed JSON -> 400 Google RPC
    const badJsonRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
      body: { kind: 'text', text: '{bad' },
    });
    expect(badJsonRes.status).toBe(400);
    expect(JSON.parse(badJsonRes.bodyText)).toMatchObject({ error: { code: 400, status: 'INVALID_ARGUMENT' } });

    // Pre-header panic response -> HTTP 500 Google RPC
    const panicResp = entries.panicResponse(new Error('gemini pre-header panic'));
    expect(panicResp.status).toBe(500);
    expect(await panicResp.json()).toMatchObject({
      error: { code: 500, status: 'INTERNAL', message: 'gemini pre-header panic' },
    });

    // models/ prefix tolerated on :generateContent + stray model stripped + usage metering (candidates + thoughts, cached split)
    const genRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/models/gemini-2.5-pro:generateContent',
      body: jsonBody({ model: 'stray-model', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(genRes.status).toBe(200);
    expect('model' in (observedGeneratePayload ?? {})).toBe(false);
    const genBody = JSON.parse(genRes.bodyText) as { candidates: Array<{ content: { parts: Array<{ text?: string; thoughtSignature?: string }> } }> };
    const parts = genBody.candidates[0]?.content.parts ?? [];
    expect(parts.map(p => p.text ?? '').join('')).toBe('Hello Gemini');
    expect(parts.some(p => typeof p.thoughtSignature === 'string' && p.thoughtSignature.length > 0)).toBe(true);
    const usage = await env.repo.usage.listAll();
    expect(usage).toHaveLength(1);
    expect(tokenCountsFromUsage(usage[0]!)).toEqual({
      input: 10,
      input_cache_read: 5,
      output: 7,
    });

    // :streamGenerateContent?alt=sse emits data: frames with no [DONE]
    const sseRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.bodyText).toContain('data: ');
    expect(sseRes.bodyText).toContain('"finishReason":"STOP"');
    expect(sseRes.bodyText).not.toContain('[DONE]');

    // :countTokens via action router (strips nested model, non-billable: aggregated requests stays at 2 from generate + stream)
    const countRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:countTokens',
      body: jsonBody({ generateContentRequest: { model: 'models/gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'count me' }] }] } }),
    });
    expect(countRes.status).toBe(200);
    expect('model' in (observedCountPayload ?? {})).toBe(false);
    expect(JSON.parse(countRes.bodyText)).toEqual({ totalTokens: 19 });
    const usageAfterCount = await env.repo.usage.listAll();
    expect(usageAfterCount).toHaveLength(1);
    expect(usageAfterCount[0]?.requests).toBe(2);
  });

  it('honors Gemini thoughtSignature affinity preference across turns and emits empty-block keepalive', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gem_a', sortOrder: 0 }), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gem_b', sortOrder: 1 }), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);

    const dialed: string[] = [];
    let failA = true;
    let delayStream = false;
    let markStreamPulled!: () => void;
    const streamPulled = new Promise<void>(resolve => { markStreamPulled = resolve; });
    let releaseStream!: () => void;
    const streamGate = new Promise<void>(resolve => { releaseStream = resolve; });

    const plugin = makePlugin('custom', {
      geminiGenerateContent: upstreamStagePipelines.geminiGenerateContent(async (req, scope) => {
        dialed.push(req.upstream.id);
        if (failA && req.upstream.id === 'up_gem_a') {
          return {
            'outbound.http.head': ok({ status: 503, headers: [['content-type', 'text/plain']] }),
            response: err({
              kind: 'raw',
              body: { kind: 'text', text: 'overloaded' },
            }),
          };
        }
        const shouldDelay = delayStream;
        const stream = createStream<Result<GeminiGenerateContentStreamEvent, UpstreamStreamError>>(scope, () => (async function* () {
          if (shouldDelay) {
            markStreamPulled();
            await streamGate;
          }
          yield ok({
            candidates: [{
              index: 0,
              content: {
                role: 'model',
                parts: [
                  { text: 'thinking', thought: true, thoughtSignature: `sig_${req.upstream.id}` },
                  { text: `reply from ${req.upstream.id}` },
                ],
              },
              finishReason: 'STOP',
            }],
          });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createGeminiGenerateContentEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const turn1 = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
      body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }] }),
    });
    expect(turn1.status).toBe(200);
    expect(dialed).toEqual(['up_gem_a', 'up_gem_b']);
    const turn1Body = JSON.parse(turn1.bodyText) as { candidates: Array<{ content: unknown }> };

    // Turn 2 replays model content with wrapped thoughtSignature -> prefers up_gem_b!
    failA = false;
    delayStream = true;
    dialed.length = 0;
    vi.useFakeTimers();
    try {
      const turn2Promise = runHttpEntry(entries.generate, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        body: jsonBody({
          contents: [
            { role: 'user', parts: [{ text: 'turn 1' }] },
            turn1Body.candidates[0]!.content,
            { role: 'user', parts: [{ text: 'turn 2' }] },
          ],
        }),
      });
      await streamPulled;
      await vi.advanceTimersByTimeAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
      releaseStream();
      const turn2 = await turn2Promise;
      expect(turn2.status).toBe(200);
      expect(dialed).toEqual(['up_gem_b']);
      expect(turn2.bodyText.startsWith('\n\n')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('normalizes Google RPC array-wrapped errors, catches mid-stream panics, and checks stream completeness', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);

    const rpcErrorPlugin = makePlugin('custom', {
      geminiGenerateContent: compose({
        name: 'test:upstream:gemini-rpc-array-error',
        spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.geminiGenerateContent],
        request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createDecodeProtocolResponseStage('geminiGenerateContent'),
          defineTerminal({
            name: 'test:upstream:gemini-rpc-array-error:wire',
            response: {
              'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
              'outbound.http.body': required<Result<HttpResponseBody<SseReadableFrame>, HttpTransportFailure>>(),
            },
            execute: async () => ({
              'outbound.http.head': ok({
                status: 400,
                headers: [['content-type', 'application/json'], ['request-id', 'req_rpc_412']] as HttpHeaders,
              }),
              'outbound.http.body': ok({
                kind: 'json' as const,
                value: [{ error: { code: 412, status: 'FAILED_PRECONDITION', message: 'not ready' } }],
              }),
            }),
          }),
        ],
      }),
    });

    const rpcErrorEntries = createGeminiGenerateContentEntries({
      plugins: [rpcErrorPlugin],
      peerBodies: makeStubPeerBodies(),
    });

    const errRes = await runHttpEntry(rpcErrorEntries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
      body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(errRes.status).toBe(412);
    expect(errRes.headers.some(([name, v]) => name.toLowerCase() === 'request-id' && v === 'req_rpc_412')).toBe(true);
    expect(JSON.parse(errRes.bodyText)).toEqual({
      error: { code: 412, status: 'FAILED_PRECONDITION', message: 'not ready' },
    });

    let mode: 'truncated' | 'panic' = 'truncated';
    const streamPlugin = makePlugin('custom', {
      geminiGenerateContent: upstreamStagePipelines.geminiGenerateContent(async (_req, scope) => {
        const stream = createStream<Result<GeminiGenerateContentStreamEvent, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }] });
          if (mode === 'panic') throw new Error('gemini stream panic');
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createGeminiGenerateContentEntries({
      plugins: [streamPlugin],
      peerBodies: makeStubPeerBodies(),
    });
    const truncRes = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(truncRes.status).toBe(200);
    expect(truncRes.bodyText).toContain('without a terminal event');

    mode = 'panic';
    const logs: LogEntry[] = [];
    const panicRes = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    }, { logs });
    expect(panicRes.status).toBe(200);
    expect(panicRes.bodyText).toContain('gemini stream panic');
    expect(panicRes.bodyText).toContain('"code":500');
    expect(logs.some(entry => entry.level === 'error')).toBe(true);
  });

  it('immutably strips unsupported parts/tools/safetySettings (preserving JSON.rawJSON) and suppresses thought parts on translated targets', async () => {
    const rawNum = (JSON as typeof JSON & { rawJSON: (text: string) => unknown }).rawJSON('1.0');
    const frozenPayload: GeminiGenerateContentPayload = Object.freeze({
      contents: Object.freeze([
        Object.freeze({
          role: 'user' as const,
          parts: Object.freeze([
            Object.freeze({ text: 'keep' }),
            Object.freeze({ fileData: { fileUri: 'gs://bucket/a.png' } }),
            Object.freeze({ functionCall: { name: 'fn', args: { num: rawNum } } }),
          ]),
        }),
      ]) as GeminiGenerateContentPayload['contents'],
      tools: [
        { googleSearch: {} },
        { googleSearch: {}, functionDeclarations: [{ name: 'fn' }] },
      ],
      safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }],
    });

    const cleaned = stripSafetySettingsFromPayload(
      stripUnsupportedToolsFromPayload(stripUnsupportedPartFieldsFromPayload(frozenPayload)),
    );
    expect(cleaned.safetySettings).toBeUndefined();
    expect(cleaned.tools).toEqual([{ functionDeclarations: [{ name: 'fn' }] }]);
    expect(cleaned.contents[0]?.parts).toHaveLength(2);
    // Preserves JSON.rawJSON leaf by identity via immutable copy-on-write.
    expect((cleaned.contents[0]?.parts?.[1] as { functionCall?: { args?: { num?: unknown } } }).functionCall?.args?.num).toBe(rawNum);

    // End-to-end translated Gemini -> OpenAI Chat Completions suppresses thought parts unless includeThoughts is true.
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_chat_for_gem' }), [
      makeTestUpstreamModel({ id: 'gpt-for-gem', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const plugin = makePlugin('custom', {
      openaiChatCompletions: upstreamStagePipelines.openaiChatCompletions(async (_req, scope) => {
        const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({
            id: 'chatcmpl_gem_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-for-gem',
            choices: [{ index: 0, delta: { reasoning_text: 'secret thought', content: 'visible answer' } as never, finish_reason: null }],
          });
          yield ok({
            id: 'chatcmpl_gem_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-for-gem',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const bodies = {} as {
      gemini: ChatBodyPipeline<'geminiGenerateContent'>;
      chat: ChatBodyPipeline<'openaiChatCompletions'>;
    };
    const peerBodies: ChatPeerBodies = {
      geminiGenerateContent: () => bodies.gemini,
      openaiChatCompletions: () => bodies.chat,
      anthropicMessages: stubUnreachableAnthropicBody,
      openaiResponses: stubUnreachableOpenAIResponsesBody,
    };
    bodies.gemini = createGeminiGenerateContentBody({ plugins: [plugin], peerBodies });
    bodies.chat = createOpenAIChatCompletionsBody({ plugins: [plugin], peerBodies });
    const entries = createGeminiGenerateContentEntries({ plugins: [plugin], peerBodies, body: bodies.gemini });

    const res = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gpt-for-gem:generateContent',
      body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.bodyText) as { candidates: Array<{ content: { parts: Array<{ text?: string; thought?: boolean }> } }> };
    expect(body.candidates[0]?.content.parts.some(p => p.thought === true)).toBe(false);
    expect(body.candidates[0]?.content.parts.some(p => p.text === 'visible answer')).toBe(true);
  });

  it('translates Gemini countTokens through Anthropic Messages without billing', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_anth_for_gem' }), [
      makeTestUpstreamModel({ id: 'claude-for-gem', endpoints: { anthropicMessages: {} } }),
    ]);

    let observedAnthropicBeta: readonly string[] | undefined;
    const plugin = makePlugin('custom', {
      anthropicMessagesCountTokens: upstreamStagePipelines.anthropicMessagesCountTokens(async req => {
        observedAnthropicBeta = req.anthropicBeta;
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({ total_tokens: 33 }),
        };
      }),
    });

    const entries = createGeminiGenerateContentEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const res = await runHttpEntry(entries.countTokens, env.services, {
      url: 'http://localhost/v1beta/models/claude-for-gem:countTokens',
      body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'count via anthropic' }] }] }),
    });
    expect(res.status).toBe(200);
    expect(observedAnthropicBeta).toEqual([]);
    expect(JSON.parse(res.bodyText)).toEqual({ totalTokens: 33 });
    expect(await env.repo.usage.listAll()).toHaveLength(0);
  });
});

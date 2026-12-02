import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../../../src/data-plane/http/serve-pipeline-http.ts';
import type { ModelCandidate } from '../../../../../src/data-plane/models/resolution.ts';
import { createAnthropicMessagesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/body.ts';
import { createAnthropicMessagesHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/http.ts';
import {
  chatOperationFacts,
  type ChatBodyPipeline,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createOpenAIResponsesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/body.ts';
import {
  type ChatTargetApi,
  type GatewayAuth,
  type GatewaySubRequestEntries,
  type LocalWebSearchQueryEntry,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import type { WebSearchBackendResult } from '../../../../../src/data-plane/pipelines/common/lib/web-search-types.ts';
import type { GatewayServices } from '../../../../../src/data-plane/pipelines/common/services.ts';
import { localWebSearchFetchPageEntry, localWebSearchQueryEntry } from '../../../../../src/data-plane/pipelines/search/local-web-search/operation.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../../src/repo/types.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import { createStrictWaitUntil } from '../../strict-wait-until.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  defineFacts,
  optional,
  required,
  type Deferred,
  type Result,
} from '@floway-dev/pipeline';
import {
  createAnthropicMessagesUsage,
  toAnthropicMessagesUsageDelta,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  OPTIONAL_FLAG_IDS,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type AnthropicMessagesRequestPayload,
  type FlagDefaults,
  type FlagId,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamPipelines,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = '34'.repeat(32);
const ALL_FLAGS_OFF = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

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
  id: 'key_anth_msg',
  userId,
  name: 'anth-msg',
  key: 'sk-anth-msg',
  serverSecret: SERVER_SECRET,
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
  openaiResponsesRetentionSeconds: 0,
});

const createStubPlugin = (kind: UpstreamKind, pipelines: UpstreamPipelines): UpstreamPlugin => ({
  kind,
  defaultFlags: ALL_FLAGS_OFF,
  pipelines,
  getModels: async () => [],
});

const createAnthropicProvider = (
  handler: (
    facts: {
      readonly 'http.headers': HttpHeaders;
      readonly payload: AnthropicMessagesRequestPayload;
    },
    emit: {
      readonly stream: (
        gen: (signal: AbortSignal) => AsyncGenerator<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>, void, unknown>,
      ) => { readonly http: HttpResponseFact; readonly outcome: UpstreamOutcome<'anthropicMessages'> };
    },
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'anthropicMessages'>;
  }>,
): UpstreamPipeline<'anthropicMessages'> =>
  upstreamOperationFacts<'anthropicMessages'>().compose('stub:anthropic-messages', {
    entry: upstreamEntrySlots<'anthropicMessages'>(),
    exit: upstreamExitSlots<'anthropicMessages'>(),
    stages: [],
    ending: upstreamOperationFacts<'anthropicMessages'>().defineStage({
      name: 'stub:anthropic-messages:dial',
      request: { needs: upstreamEntrySlots<'anthropicMessages'>() },
      return: { provides: upstreamExitSlots<'anthropicMessages'>() },
      execute: async (facts, scope) => await handler(facts, {
        stream: gen => ({
          http: { status: 200, headers: [], body: null, startedAt: performance.now() },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(
              producer => gen(producer.signal),
            ),
          },
        }),
      }),
    }),
  });

const createOpenAIResponsesProvider = (
  handler: (
    facts: {
      readonly 'http.headers': HttpHeaders;
      readonly payload: CanonicalOpenAIResponsesPayload;
    },
    emit: {
      readonly stream: (
        gen: (signal: AbortSignal) => AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>, void, unknown>,
      ) => { readonly http: HttpResponseFact; readonly outcome: UpstreamOutcome<'openaiResponses'> };
    },
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiResponses'>;
  }>,
): UpstreamPipeline<'openaiResponses'> =>
  upstreamOperationFacts<'openaiResponses'>().compose('stub:openai-responses', {
    entry: upstreamEntrySlots<'openaiResponses'>(),
    exit: upstreamExitSlots<'openaiResponses'>(),
    stages: [],
    ending: upstreamOperationFacts<'openaiResponses'>().defineStage({
      name: 'stub:openai-responses:dial',
      request: { needs: upstreamEntrySlots<'openaiResponses'>() },
      return: { provides: upstreamExitSlots<'openaiResponses'>() },
      execute: async (facts, scope) => await handler(facts, {
        stream: gen => ({
          http: { status: 200, headers: [], body: null, startedAt: performance.now() },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(
              producer => gen(producer.signal),
            ),
          },
        }),
      }),
    }),
  });

const unusedBody = <Op extends ChatTargetApi>(): (() => ChatBodyPipeline<Op>) => {
  const space = chatOperationFacts<Op>();
  const stub = space.compose(`stub:unused:${Math.random().toString(36).slice(2)}`, {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<Op>>(),
      targetApi: optional<ChatTargetApi>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<Op>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [],
    ending: space.defineStage({
      name: 'stub:unused:exec',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          auth: required<GatewayAuth>(),
          requestedModel: required<string>(),
          candidate: required<ModelCandidate>(),
          payload: required<UpstreamPayload<Op>>(),
          targetApi: optional<ChatTargetApi>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
      execute: async () => {
        throw new Error('Unexpected target translation');
      },
    }),
  });
  return () => stub;
};

const unusedSubRequests = (
  localWebSearchQuery: LocalWebSearchQueryEntry = localWebSearchQueryEntry,
): GatewaySubRequestEntries => ({
  imageGenerations: (() => {
    throw new Error('unexpected imageGenerations');
  }) as unknown as GatewaySubRequestEntries['imageGenerations'],
  imageEdits: (() => {
    throw new Error('unexpected imageEdits');
  }) as unknown as GatewaySubRequestEntries['imageEdits'],
  alphaSearch: (() => {
    throw new Error('unexpected alphaSearch');
  }) as unknown as GatewaySubRequestEntries['alphaSearch'],
  localWebSearchQuery,
  localWebSearchFetchPage: localWebSearchFetchPageEntry,
});

const standardAnthropicEvents = (model: string, text: string): readonly AnthropicMessagesStreamEventEx[] => [
  {
    type: 'message_start',
    message: {
      id: 'msg_test_1',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_details: null,
      container: null,
      diagnostics: null,
      stop_sequence: null,
      usage: createAnthropicMessagesUsage(15, 0),
    },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null },
    usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(15, 7)),
  },
  { type: 'message_stop' },
];

describe('chat/anthropic-messages pipeline', () => {
  it('streams SSE with ping keepalive, non-streaming JSON, mid-stream onPanic api_error frame, and cheap collect overflow', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const model: UpstreamModel = {
      id: 'claude-sonnet-4-5',
      upstreamModelId: 'claude-sonnet-4-5',
      limits: {},
      kind: 'chat',
      endpoints: { anthropicMessages: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-anth', name: 'Anthropic' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    let mode: 'slow-stream' | 'normal' | 'panic' | 'huge' = 'slow-stream';
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        anthropicMessages: createAnthropicProvider(async (_facts, emit) => emit.stream(async function* () {
          if (mode === 'slow-stream') {
            const events = standardAnthropicEvents('claude-sonnet-4-5', 'Hello Floway');
            yield { ok: true, value: events[0]! };
            await new Promise(resolve => setTimeout(resolve, 65));
            for (const event of events.slice(1)) {
              yield { ok: true, value: event };
            }
            return;
          }
          if (mode === 'panic') {
            yield { ok: true, value: standardAnthropicEvents('claude-sonnet-4-5', '')[0]! };
            throw new Error('simulated mid-stream stage panic');
          }
          if (mode === 'huge') {
            for (const event of standardAnthropicEvents('claude-sonnet-4-5', 'x'.repeat(8192))) {
              yield { ok: true, value: event };
            }
            return;
          }
          for (const event of standardAnthropicEvents('claude-sonnet-4-5', 'Sync answer')) {
            yield { ok: true, value: event };
          }
        })),
      }),
    };

    const body = createAnthropicMessagesBodyPipeline({
      plugins,
      targets: {
        openaiResponses: unusedBody<'openaiResponses'>(),
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: { localWebSearchQuery: localWebSearchQueryEntry },
    });
    const entry = asEntry(createAnthropicMessagesHttpPipeline({
      body,
      encode: { keepAliveIntervalMs: 20, maxCollectBytes: 4096 },
    }));

    const bg = createStrictWaitUntil();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/messages', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.anthropicMessages.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));

    // 1. Streaming SSE emits keepalive ping event and message_stop.
    mode = 'slow-stream';
    const sseRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain('event: ping\ndata: {"type":"ping"}\n\n');
    expect(sseText).toContain('Hello Floway');
    expect(sseText).toContain('event: message_stop');

    // 2. Non-streaming JSON response + usage + performance.
    mode = 'normal';
    const jsonRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        stream: false,
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    expect(jsonRes.status).toBe(200);
    const jsonBody = await jsonRes.json() as { content: Array<{ type: string; text?: string }> };
    expect(jsonBody.content.find(block => block.type === 'text')?.text).toBe('Sync answer');
    await bg.drainAndExpectNoErrors();

    // 3. Mid-stream panic emits Anthropic SSE `event: error` with type `api_error`.
    mode = 'panic';
    const panicRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'Boom' }],
      }),
    });
    expect(panicRes.status).toBe(200);
    const panicText = await panicRes.text();
    expect(panicText).toContain('event: error');
    expect(panicText).toContain('"type":"api_error"');
    expect(panicText).toContain('simulated mid-stream stage panic');
    const panicErrors = await bg.takeErrors();
    expect(panicErrors.every(error => error instanceof Error && error.message.includes('simulated mid-stream stage panic'))).toBe(true);

    // 4. Non-streaming collect overflow returns clean 502 error JSON without RangeError.
    mode = 'huge';
    const hugeRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        stream: false,
        messages: [{ role: 'user', content: 'Big' }],
      }),
    });
    expect(hugeRes.status).toBe(502);
    const hugeJson = await hugeRes.json() as { error: { message: string } };
    expect(hugeJson.error.message).toContain('maximum buffer size');

    await bg.drainAndExpectNoErrors();
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]!.requests).toBe(3);
    expect(tokenCountsFromUsage(usageRows[0]!).input).toBe(45);
    expect(tokenCountsFromUsage(usageRows[0]!).output).toBe(21);
    const perfRows = await repo.performance.listAll();
    expect(perfRows.some(row => row.operation === 'chat')).toBe(true);
  });

  it('extracts & isolates anthropic-beta, rejects body beta fields, applies shaping flags, answers Claude Code probe locally, and catches truncated streams before metering', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const nativeModel: UpstreamModel = {
      id: 'claude-shaped',
      upstreamModelId: 'claude-shaped',
      limits: {},
      kind: 'chat',
      endpoints: { anthropicMessages: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [
        'rewrite-all-system-to-user',
        'strip-billing-attribution',
        'disable-reasoning-on-forced-tool-choice',
        'empty-tools-tool-choice-none',
      ] as readonly FlagId[],
    };
    const translatedModel: UpstreamModel = {
      id: 'gpt-via-anthropic',
      upstreamModelId: 'gpt-via-anthropic',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-multi', name: 'Multi' }),
      modelsWrite: {
        models: [
          { model: nativeModel, source: 'auto' },
          { model: translatedModel, source: 'auto' },
        ],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const seenAnthropic: Array<{ readonly headers: HttpHeaders; readonly payload: AnthropicMessagesRequestPayload }> = [];
    const seenResponses: Array<{ readonly headers: HttpHeaders; readonly payload: CanonicalOpenAIResponsesPayload }> = [];
    let truncateNative = false;

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        anthropicMessages: createAnthropicProvider(async (facts, emit) => {
          seenAnthropic.push({ headers: facts['http.headers'], payload: facts.payload });
          return emit.stream(async function* () {
            const events = standardAnthropicEvents('claude-shaped', 'ok');
            if (truncateNative) {
              // Omit message_stop so stream-completeness catches truncation before metering.
              yield { ok: true, value: events[0]! };
              yield { ok: true, value: events[1]! };
              yield { ok: true, value: events[2]! };
              return;
            }
            for (const event of events) yield { ok: true, value: event };
          });
        }),
        openaiResponses: createOpenAIResponsesProvider(async (facts, emit) => {
          seenResponses.push({ headers: facts['http.headers'], payload: facts.payload });
          return emit.stream(async function* () {
            const response = {
              id: 'resp_translated_1',
              object: 'response' as const,
              model: 'gpt-via-anthropic',
              status: 'completed' as const,
              error: null,
              incomplete_details: null,
              output: [
                {
                  type: 'message' as const,
                  id: 'msg_1',
                  role: 'assistant' as const,
                  status: 'completed' as const,
                  content: [{ type: 'output_text' as const, text: 'from responses', annotations: [] }],
                },
              ],
              usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
            };
            yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } } };
            yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } } };
            yield { ok: true, value: { type: 'response.output_text.delta', sequence_number: 2, item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'from responses' } };
            yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: response.output[0]! } };
            yield { ok: true, value: { type: 'response.completed', sequence_number: 4, response } };
          });
        }),
      }),
    };

    const holder: {
      anthropic?: ChatBodyPipeline<'anthropicMessages'>;
      responses?: ChatBodyPipeline<'openaiResponses'>;
    } = {};
    holder.responses = createOpenAIResponsesBodyPipeline({
      plugins,
      targets: {
        anthropicMessages: () => holder.anthropic!,
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: unusedSubRequests(),
    });
    holder.anthropic = createAnthropicMessagesBodyPipeline({
      plugins,
      targets: {
        openaiResponses: () => holder.responses!,
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: { localWebSearchQuery: localWebSearchQueryEntry },
    });
    const entry = asEntry(createAnthropicMessagesHttpPipeline({ body: holder.anthropic }));

    const bg = createStrictWaitUntil();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/messages', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.anthropicMessages.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));

    // 1. Claude Code probe answered locally with zero upstream dial, zero-token usage row, and zero perf sample.
    const probeRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'claude-cli/2.1.226 (external, cli)',
      },
      body: JSON.stringify({
        model: 'claude-shaped',
        max_tokens: 1,
        stream: false,
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    expect(probeRes.status, await probeRes.clone().text()).toBe(200);
    expect(await probeRes.json()).toMatchObject({ stop_reason: 'max_tokens', model: 'claude-shaped' });
    expect(seenAnthropic).toHaveLength(0);
    await bg.drainAndExpectNoErrors();
    expect(await repo.performance.listAll()).toHaveLength(0);
    const probeUsage = await repo.usage.listAll();
    expect(probeUsage).toHaveLength(1);
    expect(probeUsage[0]!.requests).toBe(1);
    expect(probeUsage[0]!.metrics).toEqual([]);

    // 2. Reject body `anthropic_beta` and missing `messages` with 400.
    const rejectBetaRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-shaped',
        max_tokens: 64,
        anthropic_beta: ['prompt-caching-2024-07-31'],
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    expect(rejectBetaRes.status).toBe(400);
    const rejectMissingMessagesRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-shaped',
        max_tokens: 64,
      }),
    });
    expect(rejectMissingMessagesRes.status).toBe(400);
    expect(seenAnthropic).toHaveLength(0);

    // 3. Shaping flags + anthropic-beta extraction/header strip on native egress.
    const shapedRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-beta': 'prompt-caching-2024-07-31',
      },
      body: JSON.stringify({
        model: 'claude-shaped',
        max_tokens: 64,
        stream: false,
        system: [
          { type: 'text', text: 'x-anthropic-billing-header: secret-tag' },
          { type: 'text', text: 'Stay concise.' },
        ],
        thinking: { type: 'enabled', budget_tokens: 1024 },
        tools: [],
        tool_choice: { type: 'any' },
        messages: [{ role: 'user', content: 'Test flags' }],
      }),
    });
    expect(shapedRes.status).toBe(200);
    expect(seenAnthropic).toHaveLength(1);
    expect(seenAnthropic[0]?.payload.anthropicBeta).toEqual(['prompt-caching-2024-07-31']);
    expect(getHeader(seenAnthropic[0]!.headers, 'anthropic-beta')).toBeUndefined();
    expect(seenAnthropic[0]?.payload.body.system).toBe('');
    expect(JSON.stringify(seenAnthropic[0]?.payload.body.messages)).not.toContain('x-anthropic-billing-header');
    expect(JSON.stringify(seenAnthropic[0]?.payload.body.messages)).toContain('Stay concise.');
    expect(seenAnthropic[0]?.payload.body.thinking).toEqual({ type: 'disabled' });
    expect(seenAnthropic[0]?.payload.body.tools).toEqual([]);
    expect(seenAnthropic[0]?.payload.body.tool_choice).toEqual({ type: 'none' });

    // 4. Translation isolation: `anthropic-beta` never leaks to OpenAI Responses target,
    // and floating-point integers (0.0, 1.0, 2048.0) in tool schemas and thinking budgets
    // translate cleanly without raw-number wrapper objects or 500 TypeErrors.
    const translatedRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-beta': 'interleaved-thinking-2025-05-14',
      },
      body: '{"model":"gpt-via-anthropic","max_tokens":64.0,"stream":false,"thinking":{"type":"enabled","budget_tokens":2048.0},"tools":[{"name":"score","description":"rate","input_schema":{"type":"object","properties":{"value":{"type":"number","minimum":0.0,"maximum":1.0}}}}],"messages":[{"role":"user","content":"Translate me"}]}',
    });
    expect(translatedRes.status, await translatedRes.clone().text()).toBe(200);
    expect(seenResponses).toHaveLength(1);
    expect(getHeader(seenResponses[0]!.headers, 'anthropic-beta')).toBeUndefined();
    expect((seenResponses[0]!.payload as unknown as Record<string, unknown>).betas).toBeUndefined();
    expect(JSON.stringify(seenResponses[0]!.payload)).not.toContain('rawJSON');
    expect(seenResponses[0]!.payload.tools).toEqual([
      expect.objectContaining({
        type: 'function',
        name: 'score',
        parameters: expect.objectContaining({
          properties: { value: { type: 'number', minimum: 0, maximum: 1 } },
        }),
      }),
    ]);

    // 5. Truncated stream (missing message_stop) emits Err before metering and records performance error.
    truncateNative = true;
    const truncRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-shaped',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'Truncate' }],
      }),
    });
    expect(truncRes.status).toBe(200);
    const truncText = await truncRes.text();
    expect(truncText).toContain('event: error');

    await bg.drainAndExpectNoErrors();
    const perfRows = await repo.performance.listAll();
    expect(perfRows.some(row => row.operation === 'chat' && (row.errorsWithOutput + row.errorsNoOutput) > 0)).toBe(true);
  });

  it('runs web-search-shim through isolated localWebSearchQuery sub-request and emits pause_turn + server_tool_use metrics', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);
    await repo.webSearchConfig.save({
      backend: 'tavily',
      tavily: { apiKey: 'tvly-test-key' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
    });

    const model: UpstreamModel = {
      id: 'claude-search',
      upstreamModelId: 'claude-search',
      limits: {},
      kind: 'chat',
      endpoints: { anthropicMessages: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: ['anthropic-messages-web-search-shim'] as readonly FlagId[],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-search', name: 'Search' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    let subRequestDumpWasNull = false;
    let subRequestFetcherWasUnwrapped = false;
    const seenQueries: string[] = [];

    const stubSearchSpace = defineFacts<
      {
        readonly auth: GatewayAuth;
        readonly backend: unknown;
        readonly backendName: string;
        readonly request: { readonly query: string };
      },
      { readonly result: WebSearchBackendResult },
      GatewayServices
    >();
    const stubLocalSearchQuery = asEntry(stubSearchSpace.compose('test:local-web-search:query', {
      entry: {
        auth: required<GatewayAuth>(),
        backend: required<unknown>(),
        backendName: required<string>(),
        request: required<{ readonly query: string }>(),
      },
      exit: {
        result: required<WebSearchBackendResult>(),
      },
      stages: [],
      ending: stubSearchSpace.defineStage({
        name: 'test:local-web-search:exec',
        request: {
          needs: {
            auth: required<GatewayAuth>(),
            backend: required<unknown>(),
            backendName: required<string>(),
            request: required<{ readonly query: string }>(),
          },
        },
        return: {
          provides: {
            result: required<WebSearchBackendResult>(),
          },
        },
        execute: async (facts, scope) => {
          subRequestDumpWasNull = scope.services.dump === undefined;
          subRequestFetcherWasUnwrapped = scope.services.fetcher === scope.services.unwrappedFetcher;
          seenQueries.push(facts.request.query);
          return {
            result: {
              type: 'ok',
              results: [
                {
                  title: 'Floway Docs',
                  source: 'https://floway.example/docs',
                  content: [{ type: 'text', text: 'Floway pipeline documentation' }],
                },
              ],
            },
          };
        },
      }),
    })) as unknown as LocalWebSearchQueryEntry;

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        anthropicMessages: createAnthropicProvider(async (_facts, emit) => emit.stream(async function* () {
          yield {
            ok: true,
            value: {
              type: 'message_start',
              message: {
                id: 'msg_ws_1',
                type: 'message',
                role: 'assistant',
                model: 'claude-search',
                content: [],
                stop_reason: null,
                stop_details: null,
                container: null,
                diagnostics: null,
                stop_sequence: null,
                usage: createAnthropicMessagesUsage(20, 0),
              },
            },
          };
          yield {
            ok: true,
            value: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'toolu_ws_1', name: 'web_search', input: {} },
            },
          };
          yield {
            ok: true,
            value: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: '{"query":"floway docs"}' },
            },
          };
          yield { ok: true, value: { type: 'content_block_stop', index: 0 } };
          yield {
            ok: true,
            value: {
              type: 'message_delta',
              delta: { container: null, stop_reason: 'tool_use', stop_details: null, stop_sequence: null },
              usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(20, 12)),
            },
          };
          yield { ok: true, value: { type: 'message_stop' } };
        })),
      }),
    };

    const body = createAnthropicMessagesBodyPipeline({
      plugins,
      targets: {
        openaiResponses: unusedBody<'openaiResponses'>(),
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: { localWebSearchQuery: stubLocalSearchQuery },
    });
    const entry = asEntry(createAnthropicMessagesHttpPipeline({ body }));

    const bg = createStrictWaitUntil();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/messages', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.anthropicMessages.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));

    const res = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-search',
        max_tokens: 128,
        stream: false,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: 'Find Floway docs' }],
      }),
    });

    expect(res.status, await res.clone().text()).toBe(200);
    const bodyJson = await res.json() as {
      stop_reason: string;
      content: Array<{ type: string; name?: string; tool_use_id?: string }>;
      usage: { server_tool_use?: { web_search_requests: number } };
    };
    expect(seenQueries).toEqual(['floway docs']);
    expect(subRequestDumpWasNull).toBe(true);
    expect(subRequestFetcherWasUnwrapped).toBe(true);
    expect(bodyJson.stop_reason).toBe('pause_turn');
    expect(bodyJson.content.map(block => block.type)).toEqual([
      'redacted_thinking',
      'server_tool_use',
      'web_search_tool_result',
    ]);
    expect(bodyJson.usage.server_tool_use?.web_search_requests).toBe(1);

    await bg.drainAndExpectNoErrors();
  });

  it('handles translated truncation, Ok error events through serialize/affinity/web-search-shim, abort-first 499, inconsistent 5m/1h cache usage, and web-search abort vs panic', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);
    await repo.webSearchConfig.save({
      backend: 'tavily',
      tavily: { apiKey: 'tvly-key' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
    });

    const nativeModel: UpstreamModel = {
      id: 'claude-edge',
      upstreamModelId: 'claude-edge',
      limits: {},
      kind: 'chat',
      endpoints: { anthropicMessages: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: ['serialize-stream-items', 'anthropic-messages-web-search-shim'],
    };
    const translatedModel: UpstreamModel = {
      id: 'gpt-edge-translated',
      upstreamModelId: 'gpt-edge-translated',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-edge', name: 'Edge' }),
      modelsWrite: {
        models: [
          { model: nativeModel, source: 'auto' },
          { model: translatedModel, source: 'auto' },
        ],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    let nativeMode:
      | 'ok-error-interleaved'
      | 'ok-error-mid-search'
      | 'search-abort-err'
      | 'search-abort-panic'
      | 'inconsistent-cache'
      | 'abort-scalar'
      | 'abort-stream'
      | 'complete-under-abort'
      | 'truncated-under-abort' = 'ok-error-interleaved';
    let activeAbortController: AbortController | undefined;

    const searchSpace = defineFacts<
      {
        readonly auth: GatewayAuth;
        readonly backend: unknown;
        readonly backendName: 'exa' | 'tavily' | 'firecrawl';
        readonly request: { readonly query: string };
      },
      { readonly result: WebSearchBackendResult }
    >();
    const stubSearchEntry: LocalWebSearchQueryEntry = asEntry(searchSpace.compose('test:edge-web-search', {
      entry: {
        auth: required<GatewayAuth>(),
        backend: required<unknown>(),
        backendName: required<'exa' | 'tavily' | 'firecrawl'>(),
        request: required<{ readonly query: string }>(),
      },
      exit: {
        result: required<WebSearchBackendResult>(),
      },
      stages: [],
      ending: searchSpace.defineStage({
        name: 'test:edge-web-search:exec',
        request: {
          needs: {
            auth: required<GatewayAuth>(),
            backend: required<unknown>(),
            backendName: required<'exa' | 'tavily' | 'firecrawl'>(),
            request: required<{ readonly query: string }>(),
          },
        },
        return: {
          provides: {
            result: required<WebSearchBackendResult>(),
          },
        },
        execute: async () => {
          if (nativeMode === 'search-abort-err') {
            activeAbortController?.abort(new Error('client aborted during search'));
            return { result: { type: 'error', errorCode: 'unavailable' } };
          }
          if (nativeMode === 'search-abort-panic') {
            activeAbortController?.abort(new Error('client aborted before panic'));
            throw new Error('web search stage bug after abort');
          }
          return { result: { type: 'ok', results: [] } };
        },
      }),
    }) as unknown as Parameters<typeof asEntry>[0]) as unknown as LocalWebSearchQueryEntry;

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        anthropicMessages: createAnthropicProvider(async (_facts, emit) => {
          if (nativeMode === 'abort-scalar') {
            activeAbortController?.abort(new Error('abort scalar'));
            return {
              http: { status: 502, headers: [], body: null, startedAt: performance.now() },
              outcome: {
                kind: 'error',
                error: { source: 'upstream', status: 502, body: { error: { type: 'api_error', message: 'fail' } } },
              },
            };
          }
          if (nativeMode === 'abort-stream') {
            return emit.stream(async function* () {
              activeAbortController?.abort(new Error('abort stream'));
              yield {
                ok: false,
                error: { kind: 'transport', message: 'reset', cause: new Error('reset') },
              };
            });
          }
          if (nativeMode === 'complete-under-abort') {
            return emit.stream(async function* () {
              const events = standardAnthropicEvents('claude-edge', 'finished cleanly');
              for (const event of events) {
                if (event.type === 'message_stop') {
                  activeAbortController?.abort(new Error('abort at final frame'));
                }
                yield { ok: true, value: event };
              }
            });
          }
          if (nativeMode === 'truncated-under-abort') {
            return emit.stream(async function* () {
              yield { ok: true, value: standardAnthropicEvents('claude-edge', 'partial')[0]! };
              activeAbortController?.abort(new Error('abort before message_stop'));
            });
          }
          if (nativeMode === 'ok-error-interleaved') {
            return emit.stream(async function* () {
              const start = standardAnthropicEvents('claude-edge', '')[0]!;
              yield { ok: true, value: start };
              // Interleaved open blocks (block 1 buffered behind block 0) interrupted by an Ok error event.
              yield { ok: true, value: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } } };
              yield { ok: true, value: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: null } } };
              yield {
                ok: true,
                value: {
                  type: 'error',
                  error: { type: 'overloaded_error', message: 'Upstream overloaded' },
                } as unknown as AnthropicMessagesStreamEventEx,
              };
            });
          }
          if (nativeMode === 'ok-error-mid-search') {
            return emit.stream(async function* () {
              const start = standardAnthropicEvents('claude-edge', '')[0]!;
              yield { ok: true, value: start };
              yield {
                ok: true,
                value: {
                  type: 'content_block_start',
                  index: 0,
                  content_block: { type: 'tool_use', id: 'toolu_err_1', name: 'web_search', input: {} },
                },
              };
              yield {
                ok: true,
                value: {
                  type: 'error',
                  error: { type: 'overloaded_error', message: 'Mid-search upstream error' },
                } as unknown as AnthropicMessagesStreamEventEx,
              };
            });
          }
          if (nativeMode === 'search-abort-err' || nativeMode === 'search-abort-panic') {
            return emit.stream(async function* () {
              const start = standardAnthropicEvents('claude-edge', '')[0]!;
              yield { ok: true, value: start };
              yield {
                ok: true,
                value: {
                  type: 'content_block_start',
                  index: 0,
                  content_block: { type: 'tool_use', id: 'toolu_ws_abort', name: 'web_search', input: {} },
                },
              };
              yield {
                ok: true,
                value: {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'input_json_delta', partial_json: '{"query":"abort test"}' },
                },
              };
              yield { ok: true, value: { type: 'content_block_stop', index: 0 } };
              yield { ok: true, value: { type: 'message_stop' } };
            });
          }
          // inconsistent-cache: 5m + 1h (70) !== flat cache_creation_input_tokens (50) must not throw RangeError.
          return emit.stream(async function* () {
            yield {
              ok: true,
              value: {
                type: 'message_start',
                message: {
                  id: 'msg_inconsistent_cache',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-edge',
                  content: [],
                  stop_reason: null,
                  stop_details: null,
                  container: null,
                  diagnostics: null,
                  stop_sequence: null,
                  usage: {
                    ...createAnthropicMessagesUsage(20, 0),
                    cache_creation_input_tokens: 50,
                    cache_creation: {
                      ephemeral_5m_input_tokens: 40,
                      ephemeral_1h_input_tokens: 30,
                    },
                  },
                },
              },
            };
            yield { ok: true, value: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } } };
            yield { ok: true, value: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Safe usage' } } };
            yield { ok: true, value: { type: 'content_block_stop', index: 0 } };
            yield {
              ok: true,
              value: {
                type: 'message_delta',
                delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null },
                usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(20, 6)),
              },
            };
            yield { ok: true, value: { type: 'message_stop' } };
          });
        }),
        // Translated target that emits a partial OpenAI Responses stream and closes without response.completed.
        openaiResponses: createOpenAIResponsesProvider(async (_facts, emit) => emit.stream(async function* () {
          yield {
            ok: true,
            value: {
              type: 'response.created',
              sequence_number: 0,
              response: {
                id: 'resp_trunc_1',
                object: 'response',
                model: 'gpt-edge-translated',
                status: 'in_progress',
                error: null,
                incomplete_details: null,
                output: [],
              },
            },
          };
          yield {
            ok: true,
            value: {
              type: 'response.output_item.added',
              sequence_number: 1,
              output_index: 0,
              item: { type: 'message', id: 'msg_t1', role: 'assistant', status: 'in_progress', content: [] },
            },
          };
          yield {
            ok: true,
            value: {
              type: 'response.output_text.delta',
              sequence_number: 2,
              item_id: 'msg_t1',
              output_index: 0,
              content_index: 0,
              delta: 'partial translated text',
            },
          };
        })),
      }),
    };

    const holder: {
      anthropic?: ChatBodyPipeline<'anthropicMessages'>;
      responses?: ChatBodyPipeline<'openaiResponses'>;
    } = {};
    holder.responses = createOpenAIResponsesBodyPipeline({
      plugins,
      targets: {
        anthropicMessages: () => holder.anthropic!,
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: unusedSubRequests(),
    });
    holder.anthropic = createAnthropicMessagesBodyPipeline({
      plugins,
      targets: {
        openaiResponses: () => holder.responses!,
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: { localWebSearchQuery: stubSearchEntry },
    });
    const entry = asEntry(createAnthropicMessagesHttpPipeline({ body: holder.anthropic }));

    const bg = createStrictWaitUntil();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/messages', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.anthropicMessages.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));

    // 1. Truncated translated stream caught in encode-http (both SSE trailer & non-streaming 502).
    const truncSseRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-edge-translated',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'Truncate translated sse' }],
      }),
    });
    expect(truncSseRes.status).toBe(200);
    const truncSseText = await truncSseRes.text();
    expect(truncSseText).toContain('event: error');
    expect(truncSseText).toContain('"type":"api_error"');

    const truncJsonRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-edge-translated',
        max_tokens: 64,
        stream: false,
        messages: [{ role: 'user', content: 'Truncate translated json' }],
      }),
    });
    expect(truncJsonRes.status).toBe(502);

    // 2. Ok { type: 'error' } flushes cleanly through serialize-stream + affinity + encode-http.
    nativeMode = 'ok-error-interleaved';
    const okErrRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-edge',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'Interleaved error' }],
      }),
    });
    expect(okErrRes.status).toBe(200);
    const okErrSse = await okErrRes.text();
    expect(okErrSse).toContain('event: error');
    expect(okErrSse).toContain('Upstream overloaded');
    expect(okErrSse).not.toContain('active item never closed');

    // 3. Ok { type: 'error' } mid web-search tool block passes through immediately without deferral failure.
    nativeMode = 'ok-error-mid-search';
    const midSearchErrRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-edge',
        max_tokens: 64,
        stream: true,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: 'Search then error' }],
      }),
    });
    expect(midSearchErrRes.status).toBe(200);
    const midSearchErrSse = await midSearchErrRes.text();
    expect(midSearchErrSse).toContain('Mid-search upstream error');
    expect(midSearchErrSse).not.toContain('before its content block closed');

    // 4. Inconsistent 5m/1h cache_creation usage degrades safely without RangeError.
    nativeMode = 'inconsistent-cache';
    const cacheRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-edge',
        max_tokens: 64,
        stream: false,
        messages: [{ role: 'user', content: 'Cache split test' }],
      }),
    });
    expect(cacheRes.status, await cacheRes.clone().text()).toBe(200);
    await bg.drainAndExpectNoErrors();
    const cacheUsage = (await repo.usage.listAll()).find(row => row.model === 'claude-edge');
    expect(cacheUsage).toBeDefined();
    expect(tokenCountsFromUsage(cacheUsage!)).toMatchObject({
      // 15 (ok-error-interleaved) + 15 (ok-error-mid-search) + 20 (inconsistent-cache) = 50.
      input: 50,
      input_cache_write: 50,
      output: 6,
    });

    // 5. Abort-first returns 499 empty body on scalar and non-streaming collection errors.
    nativeMode = 'abort-scalar';
    activeAbortController = new AbortController();
    const scalarAbortRes = await app.request(new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-edge', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'abort' }] }),
      signal: activeAbortController.signal,
    }));
    expect(scalarAbortRes.status).toBe(499);
    expect(await scalarAbortRes.text()).toBe('');

    nativeMode = 'abort-stream';
    activeAbortController = new AbortController();
    const streamAbortRes = await app.request(new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-edge', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'abort' }] }),
      signal: activeAbortController.signal,
    }));
    expect(streamAbortRes.status).toBe(499);
    expect(await streamAbortRes.text()).toBe('');

    // Non-streaming complete stream ending with message_stop still returns 200 even when signal aborts at/before message_stop;
    // a truncated stream without message_stop under abort returns 499.
    nativeMode = 'complete-under-abort';
    activeAbortController = new AbortController();
    const completeUnderAbortRes = await app.request(new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-edge', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'complete abort' }] }),
      signal: activeAbortController.signal,
    }));
    expect(completeUnderAbortRes.status).toBe(200);
    const completeUnderAbortBody = await completeUnderAbortRes.json() as { content: Array<{ type: string; text?: string }> };
    expect(completeUnderAbortBody.content.find(block => block.type === 'text')?.text).toBe('finished cleanly');

    nativeMode = 'truncated-under-abort';
    activeAbortController = new AbortController();
    const truncatedUnderAbortRes = await app.request(new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-edge', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'truncated abort' }] }),
      signal: activeAbortController.signal,
    }));
    expect(truncatedUnderAbortRes.status).toBe(499);
    expect(await truncatedUnderAbortRes.text()).toBe('');

    // 6. web-search-shim abort-first on backend error omits web_search_tool_result block.
    nativeMode = 'search-abort-err';
    activeAbortController = new AbortController();
    const wsAbortErrRes = await app.request(new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-edge',
        max_tokens: 64,
        stream: true,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: 'search abort err' }],
      }),
      signal: activeAbortController.signal,
    }));
    const wsAbortErrSse = await wsAbortErrRes.text();
    expect(wsAbortErrSse).not.toContain('web_search_tool_result');
    await bg.drainAndExpectNoErrors();

    // 7. web-search-shim propagates stage panic even when signal is aborted (never swallowed).
    nativeMode = 'search-abort-panic';
    activeAbortController = new AbortController();
    const wsAbortPanicSseRes = await app.request(new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-edge',
        max_tokens: 64,
        stream: true,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: 'search abort panic sse' }],
      }),
      signal: activeAbortController.signal,
    }));
    await wsAbortPanicSseRes.text().catch(() => undefined);
    const backgroundErrors = await bg.takeErrors();
    expect(
      backgroundErrors.some(error => error instanceof Error && error.message.includes('web search stage bug after abort')),
    ).toBe(true);
    expect(
      backgroundErrors.every(error => error instanceof Error && error.message.includes('web search stage bug after abort')),
    ).toBe(true);

    // Non-streaming collection also propagates the live stage panic straight to panicResponse (500).
    activeAbortController = new AbortController();
    const wsAbortPanicJsonRes = await app.request(new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-edge',
        max_tokens: 64,
        stream: false,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: 'search abort panic json' }],
      }),
      signal: activeAbortController.signal,
    }));
    expect(wsAbortPanicJsonRes.status).toBe(500);
    expect(await wsAbortPanicJsonRes.text()).toContain('web search stage bug after abort');

    await bg.drainAndExpectNoErrors();
  });
});

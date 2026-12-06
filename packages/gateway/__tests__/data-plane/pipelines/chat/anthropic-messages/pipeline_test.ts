import { describe, expect, it, vi } from 'vitest';

import {
  createAnthropicMessagesBody,
  createAnthropicMessagesEntries,
} from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/index.ts';
import {
  encodeWebSearchCitationPayload,
  encodeWebSearchResultPayload,
} from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/stages/web-search-shim.ts';
import {
  CHAT_BODY_ENTRY,
  CHAT_BODY_EXIT,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../../../../../src/data-plane/pipelines/chat/common/index.ts';
import { createOpenAIChatCompletionsBody } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/index.ts';
import {
  defineGatewayOpFacts,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
} from '../../../../../src/data-plane/pipelines/common/index.ts';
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
  createHostScope,
  createLogger,
  isStream,
  ok,
  withStageLogger,
  type CompiledPipeline,
  type HttpHeaders,
  type LogEntry,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  defineUpstreamOpFacts,
  encodeJsonBody,
  jsonProtocolError,
  OPTIONAL_FLAG_IDS,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  type AnthropicMessagesUpstreamPayload,
  type FlagDefaults,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamPipelineMap,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamServices,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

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

const stubUnreachablePeerBody = <Op extends 'geminiGenerateContent' | 'openaiChatCompletions' | 'openaiResponses'>(
  op: Op,
): ChatBodyPipeline<Op> => {
  const space = defineGatewayOpFacts<Op>();
  return space.compose(`test:stub-peer:${op}`, {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    tail: space.defineStage({
      name: `test:stub-peer:${op}`,
      needs: CHAT_BODY_ENTRY,
      returns: CHAT_BODY_EXIT,
      execute: async () => {
        throw new Error(`Unexpected call to stub peer ${op}`);
      },
    }),
  });
};

const makeStubPeerBodies = (overrides: Partial<ChatPeerBodies> = {}): ChatPeerBodies => ({
  anthropicMessages: () => { throw new Error('self peer should not be called'); },
  geminiGenerateContent: overrides.geminiGenerateContent ?? (() => stubUnreachablePeerBody('geminiGenerateContent')),
  openaiChatCompletions: overrides.openaiChatCompletions ?? (() => stubUnreachablePeerBody('openaiChatCompletions')),
  openaiResponses: overrides.openaiResponses ?? (() => stubUnreachablePeerBody('openaiResponses')),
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
  runScheduledTask: async () => {},
});

const makeUpstreamStagePipeline = <Op extends UpstreamOp>(
  op: Op,
  handler: (
    facts: {
      readonly 'http.headers': HttpHeaders;
      readonly upstream: ReturnType<typeof makeTestUpstreamSnapshot>;
      readonly model: ReturnType<typeof makeTestUpstreamModel>;
      readonly payload: unknown;
    },
    scope: {
      readonly services: UpstreamServices;
      readonly createStream: <T, E>(factory: () => AsyncIterable<import('@floway-dev/pipeline').Result<T, E>>) => import('@floway-dev/pipeline').Stream<T, E>;
    },
  ) => Promise<{
    readonly http: import('@floway-dev/upstream').HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<Op>;
    readonly usageModelKey?: string;
  }>,
) => {
  const space = defineUpstreamOpFacts<Op>();
  return space.compose(`test:upstream:${op}`, {
    entry: UPSTREAM_PIPELINE_ENTRY,
    exit: UPSTREAM_PIPELINE_EXIT,
    tail: space.defineStage({
      name: `test:upstream:${op}`,
      needs: UPSTREAM_PIPELINE_ENTRY,
      returns: UPSTREAM_PIPELINE_EXIT,
      execute: async (facts, scope) => await handler(facts as never, scope as never),
    }),
  });
};

const runHttpEntry = async (
  entry: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, import('../../../../../src/data-plane/pipelines/common/index.ts').GatewayServices>,
  services: import('../../../../../src/data-plane/pipelines/common/index.ts').GatewayServices,
  request: {
    readonly url?: string;
    readonly method?: string;
    readonly headers?: HttpHeaders;
    readonly body: Uint8Array | null;
  },
  options: { readonly logs?: LogEntry[] } = {},
) => {
  const bg: Promise<unknown>[] = [];
  const rootLog = options.logs !== undefined ? createLogger(entryLog => { options.logs!.push(entryLog); }) : undefined;
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: p => { bg.push(p); },
    ...(rootLog !== undefined ? { log: rootLog } : {}),
  });
  const call = host.run(entry, {
    'http.url': request.url ?? 'http://localhost/v1/messages',
    'http.method': request.method ?? 'POST',
    'http.headers': request.headers ?? [['content-type', 'application/json']],
    'http.body': request.body,
  }, {
    services: rootLog !== undefined ? { ...services, log: rootLog } : services,
    deriveServices: withStageLogger,
  });

  const answer = await call;
  let bodyBytes: Uint8Array;
  if (isStream(answer['http.body'])) {
    const chunks: Uint8Array[] = [];
    for await (const item of host.openStream(answer['http.body'])) {
      if (item.ok) chunks.push(item.value);
    }
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    bodyBytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bodyBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    bodyBytes = answer['http.body'] ?? new Uint8Array(0);
  }
  host.cancel(call);
  host.close();
  await Promise.allSettled(bg);
  return {
    status: answer['http.status'],
    headers: answer['http.headers'],
    bodyText: textDecoder.decode(bodyBytes),
    bodyBytes,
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
    const plugin = makePlugin('custom', {
      anthropicMessages: makeUpstreamStagePipeline('anthropicMessages', async (facts, scope) => {
        const p = facts.payload as AnthropicMessagesUpstreamPayload;
        observedBeta = p.anthropicBeta;
        observedHeaders = facts['http.headers'];
        const stream = scope.createStream<AnthropicMessagesStreamEventEx, UpstreamStreamError>(() => (async function* () {
          for (const event of makeAnthropicEvents('ok')) yield ok(event);
        })());
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream', stream } };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const betaRes = await runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({ model: 'claude-sonnet-4', max_tokens: 16, anthropic_beta: ['foo'], messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(betaRes.status).toBe(400);
    expect(JSON.parse(betaRes.bodyText)).toMatchObject({ error: { type: 'invalid_request_error', param: 'anthropic_beta' } });

    const invalidRes = await runHttpEntry(entries.generate, env.services, {
      body: textEncoder.encode('{not-json'),
    });
    expect(invalidRes.status).toBe(400);

    const okRes = await runHttpEntry(entries.generate, env.services, {
      headers: [['content-type', 'application/json'], ['anthropic-beta', 'interleaved-thinking-2025-05-14, fast-mode-2026-02-01']],
      body: encodeJsonBody({ model: 'claude-sonnet-4', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(okRes.status).toBe(200);
    expect(observedBeta).toEqual(['interleaved-thinking-2025-05-14', 'fast-mode-2026-02-01']);
    expect(observedHeaders?.some(([name]) => name.toLowerCase() === 'anthropic-beta')).toBe(false);
    expect(JSON.parse(okRes.bodyText)).toMatchObject({ role: 'assistant', stop_reason: 'end_turn' });
  });

  it('short-circuits Claude Code one-token probe in-place with zero upstream calls, zero billing, and zero perf rows', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    const upstreamCalled = vi.fn();
    const plugin = makePlugin('custom', {
      anthropicMessages: makeUpstreamStagePipeline('anthropicMessages', async () => {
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
      body: encodeJsonBody({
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
    const env = createTestPipelineEnv({ runDirectFetch: async () => new Response('ok') });
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    let mode: 'ok' | 'in-stream-error' = 'ok';
    const plugin = makePlugin('custom', {
      anthropicMessages: makeUpstreamStagePipeline('anthropicMessages', async (facts, scope) => {
        await (await scope.services.fetcher(facts.upstream, { capture: true })('https://example.test/messages', { method: 'POST' })).text();
        const stream = scope.createStream<AnthropicMessagesStreamEventEx, UpstreamStreamError>(() => (async function* () {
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
          http: { status: 200, statusText: 'OK', headers: [['x-request-id', 'req_1']] },
          outcome: { kind: 'stream', stream },
        };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const okRes = await runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({ model: 'claude-sonnet-4', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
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
      body: encodeJsonBody({ model: 'claude-sonnet-4', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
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
      anthropicMessages: makeUpstreamStagePipeline('anthropicMessages', async (_facts, scope) => {
        const stream = scope.createStream<AnthropicMessagesStreamEventEx, UpstreamStreamError>(() => (async function* () {
          yield ok(makeAnthropicEvents()[0]!);
          if (scenario === 'panic') {
            throw new Error('mid-stream boom');
          }
          // truncated: ends without message_stop
        })());
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream', stream } };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const logs: LogEntry[] = [];
    const panicRes = await runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({ model: 'claude-sonnet-4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    }, { logs });
    expect(panicRes.status).toBe(200);
    expect(panicRes.bodyText).toContain('event: message_start');
    expect(panicRes.bodyText).toContain('event: error');
    expect(panicRes.bodyText).toContain('mid-stream boom');
    expect(logs.some(entry => entry.level === 'error')).toBe(true);

    scenario = 'truncated';
    const truncRes = await runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({ model: 'claude-sonnet-4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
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

    let observedUpstreamPayload: AnthropicMessagesUpstreamPayload | undefined;
    const plugin = makePlugin('custom', {
      anthropicMessages: makeUpstreamStagePipeline('anthropicMessages', async (facts, scope) => {
        observedUpstreamPayload = facts.payload as AnthropicMessagesUpstreamPayload;
        const stream = scope.createStream<AnthropicMessagesStreamEventEx, UpstreamStreamError>(() => (async function* () {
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
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream', stream } };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const res = await runHttpEntry(entries.generate, customServices, {
      headers: [['content-type', 'application/json'], ['anthropic-beta', 'claude-code-20250219,fast-mode-2026-02-01']],
      body: encodeJsonBody({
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
    expect(observedUpstreamPayload?.anthropicBeta).toEqual(['fast-mode-2026-02-01']);
    expect(observedUpstreamPayload?.body.system).toBe('Real system prompt');
    expect(observedUpstreamPayload?.body.thinking).toEqual({ type: 'disabled' });
    expect(observedUpstreamPayload?.body.messages[1]?.role).toBe('user');
    expect((observedUpstreamPayload?.body.tools?.[0] as { input_schema?: unknown }).input_schema).toBeDefined();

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
      anthropicMessagesCountTokens: makeUpstreamStagePipeline('anthropicMessagesCountTokens', async () => ({
        http: { status: 200, statusText: 'OK', headers: [['x-count', 'native']] },
        outcome: { kind: 'result', value: { input_tokens: 42 } },
      })),
      geminiGenerateContentCountTokens: makeUpstreamStagePipeline('geminiGenerateContentCountTokens', async () => ({
        http: { status: 200, statusText: 'OK', headers: [] },
        outcome: { kind: 'result', value: { totalTokens: 77 } },
      })),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const nativeRes = await runHttpEntry(entries.countTokens, env.services, {
      url: 'http://localhost/v1/messages/count_tokens',
      body: encodeJsonBody({ model: 'claude-native', messages: [{ role: 'user', content: 'hello' }] }),
    });
    expect(nativeRes.status).toBe(200);
    expect(JSON.parse(nativeRes.bodyText)).toEqual({ input_tokens: 42 });

    const translatedRes = await runHttpEntry(entries.countTokens, env.services, {
      url: 'http://localhost/v1/messages/count_tokens',
      body: encodeJsonBody({ model: 'gemini-only', messages: [{ role: 'user', content: 'hello' }] }),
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
      openaiChatCompletions: makeUpstreamStagePipeline('openaiChatCompletions', async (_facts, scope) => {
        const stream = scope.createStream<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>(() => (async function* () {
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
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream', stream } };
      }),
    });

    const bodies = {} as {
      anthropic: ChatBodyPipeline<'anthropicMessages'>;
      chat: ChatBodyPipeline<'openaiChatCompletions'>;
    };
    const peerBodies: ChatPeerBodies = {
      anthropicMessages: () => bodies.anthropic,
      openaiChatCompletions: () => bodies.chat,
      geminiGenerateContent: () => stubUnreachablePeerBody('geminiGenerateContent'),
      openaiResponses: () => stubUnreachablePeerBody('openaiResponses'),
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
      body: encodeJsonBody({ model: 'gpt-via-anth', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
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
      anthropicMessages: makeUpstreamStagePipeline('anthropicMessages', async (facts, scope) => {
        dialed.push(facts.upstream.id);
        if (failFirst && facts.upstream.id === 'up_a') {
          return {
            http: { status: 503, statusText: 'Unavailable', headers: [['retry-after', '5']] },
            outcome: { kind: 'error', error: jsonProtocolError(503, { type: 'error', error: { type: 'overloaded_error', message: 'retry' } }, 'upstream') },
          };
        }
        const stream = scope.createStream<AnthropicMessagesStreamEventEx, UpstreamStreamError>(() => (async function* () {
          yield ok(makeAnthropicEvents()[0]!);
          yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
          yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reasoned' } });
          yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: `sig_${facts.upstream.id}` } });
          yield ok({ type: 'content_block_stop', index: 0 });
          yield ok({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: null } });
          yield ok({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `from ${facts.upstream.id}` } });
          yield ok({ type: 'content_block_stop', index: 1 });
          yield ok(makeAnthropicEvents()[4]!);
          yield ok({ type: 'message_stop' });
        })());
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream', stream } };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const turn1 = await runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({ model: 'claude-sonnet-4', max_tokens: 64, messages: [{ role: 'user', content: 'turn 1' }] }),
    });
    expect(turn1.status).toBe(200);
    expect(dialed).toEqual(['up_a', 'up_b']);
    const assistantMsg = JSON.parse(turn1.bodyText) as { content: unknown[] };

    // Turn 2 carries affinity stamped for up_b: should dial up_b FIRST even though up_a has lower sortOrder.
    failFirst = false;
    dialed.length = 0;
    const turn2 = await runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({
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

    const plugin = makePlugin('custom', {
      anthropicMessages: makeUpstreamStagePipeline('anthropicMessages', async (_facts, scope) => {
        const stream = scope.createStream<AnthropicMessagesStreamEventEx, UpstreamStreamError>(() => (async function* () {
          await new Promise(resolve => { setTimeout(resolve, 25); });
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
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream', stream } };
      }),
    });

    const entries = createAnthropicMessagesEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
      encodeOptions: { keepAliveIntervalMs: 10 },
    });

    const res = await runHttpEntry(entries.generate, env.services, {
      headers: [['content-type', 'application/json'], ['user-agent', 'ai-sdk-anthropic/4.0.71']],
      body: encodeJsonBody({ model: 'claude-sonnet-4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    expect(res.bodyText).toContain('event: ping');
    const firstStop = res.bodyText.indexOf('"text":"first"');
    const secondDelta = res.bodyText.indexOf('"text":"second"');
    expect(firstStop).toBeGreaterThan(-1);
    expect(secondDelta).toBeGreaterThan(firstStop);
  });
});

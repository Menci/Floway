import { describe, expect, it, vi } from 'vitest';

import { applyAnthropicRoleCompatibility } from '../../../../src/pipelines/chat/anthropic-messages/lib/shape.ts';
import {
  encodeWebSearchCitationPayload,
  encodeWebSearchResultPayload,
} from '../../../../src/pipelines/chat/anthropic-messages/lib/web-search-shim.ts';
import {
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  protocolError,
  serializeBufferedHttpResponseBody,
  type CompiledGatewayHttpRoute,
  type GatewayServices,
  type InboundHttpRequestBody,
} from '../../../../src/pipelines/common/index.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  rawHttpBodyFromInboundBody,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import type { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { saveUpstreamForTest, tokenCountsFromUsage } from '@floway-dev/gateway-repo/testing';
import { createLocalWebSearchStub, DEFAULT_WEB_SEARCH_CONFIG, type WebSearchBackendRequest } from '@floway-dev/gateway-web-search/testing';
import { HttpTransportError } from '@floway-dev/http';
import { createLazyText, isLazyText, rawJsonNumber, type TextValue } from '@floway-dev/json-shared';
import {
  createHostScope,
  createStream,
  ok,
  type HttpHeaders,
  type LogEntry,
  type Result,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { serializeSseFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import { withMockedFetch } from '@floway-dev/test-utils';
import {
  operationOk,
  type OperationStreamError,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const textDecoder = new TextDecoder();
const jsonBody = (value: unknown): InboundHttpRequestBody => ({ kind: 'json', value });

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_anth_1',
  kind: 'custom',
  name: 'Anthropic Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  optionOverrides: {},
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

function* searchCallsInTurn(queries: readonly string[]): Generator<AnthropicMessagesStreamEventEx> {
  const events = makeAnthropicEvents();
  yield events[0]!;
  for (const [index, query] of queries.entries()) {
    yield {
      type: 'content_block_start', index,
      content_block: { type: 'tool_use', id: `toolu_ws_${index}`, name: 'web_search', input: {} },
    };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ query }) } };
    yield { type: 'content_block_stop', index };
  }
  for (const event of events.slice(-2)) {
    yield event.type === 'message_delta' ? { ...event, delta: { ...event.delta, stop_reason: 'tool_use' } } : event;
  }
}

const searchEnv = async (options: Parameters<typeof stubUpstreamOptions>[0] = {}) => {
  const env = createTestPipelineEnv();
  const model = 'claude-sonnet-4';
  await seedUpstream(env.repo, makeUpstreamRecord(), [
    makeTestUpstreamModel({
      id: model,
      endpoints: { anthropicMessages: {} },
      options: stubUpstreamOptions({ ...options, anthropicMessagesWebSearch: 'shim' }),
    }),
  ]);
  return { env, model };
};

const withSearchCalls = async <T>(queries: readonly string[], run: () => Promise<T>) =>
  await withUpstreamHandlers({
    custom: {
      anthropicMessages: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
          for (const event of searchCallsInTurn(queries)) yield ok(event);
        })());
        return { response: operationOk({ status: 200, headers: [] }, stream) };
      },
    },
  }, run);

const runHttpEntry = async (
  compiled: CompiledGatewayHttpRoute,
  services: GatewayServices,
  request: {
    readonly url?: string;
    readonly method?: string;
    readonly headers?: HttpHeaders;
    readonly body: InboundHttpRequestBody;
  },
  options: { readonly logs?: LogEntry[]; readonly signal?: AbortSignal } = {},
) => {
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: options.signal ?? new AbortController().signal,
    waitUntil: p => { bg.push(p); },
    ...(options.logs !== undefined ? { onLog: logEntry => { options.logs!.push(logEntry); } } : {}),
  });
  const call = host.run(compiled.entry, {
    'inbound.http.url': request.url ?? 'http://localhost/v1/messages',
    'inbound.http.method': request.method ?? 'POST',
    'inbound.http.headers': request.headers ?? [['content-type', 'application/json']],
    'inbound.http.raw': rawHttpBodyFromInboundBody(host, request.body),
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
  return {
    status: head.status,
    headers: head.headers,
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
    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (req, scope) => {
          observedPayload = req.payload as AnthropicMessagesPayload;
          observedBeta = req.anthropicBeta;
          observedHeaders = req['inbound.http.headers'];
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            for (const event of makeAnthropicEvents('ok')) yield ok(event);
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      const betaRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 16, anthropic_beta: ['foo'], messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(betaRes.status).toBe(400);
      expect(JSON.parse(betaRes.bodyText)).toMatchObject({ error: { type: 'invalid_request_error', param: 'anthropic_beta' } });

      const invalidRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        body: { kind: 'invalid-json' },
      });
      expect(invalidRes.status).toBe(400);

      const okRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        headers: [['content-type', 'application/json'], ['anthropic-beta', 'interleaved-thinking-2025-05-14, fast-mode-2026-02-01']],
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(okRes.status).toBe(200);
      expect(observedBeta).toEqual(['interleaved-thinking-2025-05-14', 'fast-mode-2026-02-01']);
      expect(observedHeaders?.some(([name]) => name.toLowerCase() === 'anthropic-beta')).toBe(false);
      expect('model' in (observedPayload as unknown as Record<string, unknown>)).toBe(false);
      expect(JSON.parse(okRes.bodyText)).toMatchObject({ role: 'assistant', stop_reason: 'end_turn' });
    });
  });

  it('short-circuits Claude Code one-token probe in-place with zero upstream calls, zero billing, and zero perf rows', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    const upstreamCalled = vi.fn();
    const res = await withUpstreamHandlers({
      custom: {
        anthropicMessages: async () => {
          upstreamCalled();
          throw new Error('probe must never dial upstream');
        },
      },
    }, async () => await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
      headers: [['content-type', 'application/json'], ['user-agent', 'claude-cli/2.1.226 (external, cli)']],
      body: jsonBody({
        model: 'claude-sonnet-4',
        max_tokens: 1,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      }),
    }));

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
    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (_req, scope) => {
          const dialStartedAt = performance.now();
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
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
            'outbound.dialStartedAt': dialStartedAt,
            response: operationOk({ status: 200, headers: [['x-request-id', 'req_1']] }, stream),
          };
        },
      },
    }, async () => {
      const okRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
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
      const errRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(errRes.status).toBe(529);
      expect(JSON.parse(errRes.bodyText)).toEqual({
        type: 'error',
        error: { type: 'overloaded_error', message: 'busy' },
      });
    });
  });

  it('catches mid-stream panics in SSE encoder, enforces stream completeness, and classifies 500/502 renderHostError', async () => {
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/messages', headers: [] },
      Date.now(),
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    let scenario: 'panic' | 'truncated' = 'panic';
    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (_req, scope) => {
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok(makeAnthropicEvents()[0]!);
            if (scenario === 'panic') {
              throw new Error('mid-stream boom');
            }
            // truncated: ends without message_stop
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      const logs: LogEntry[] = [];
      const panicRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      }, { logs });
      expect(panicRes.status).toBe(200);
      expect(panicRes.bodyText).toContain('event: message_start');
      expect(panicRes.bodyText).toContain('event: error');
      expect(panicRes.bodyText).toContain('mid-stream boom');
      expect(logs.some(entry => entry.level === 'error')).toBe(true);

      scenario = 'truncated';
      const truncRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(truncRes.status).toBe(200);
      expect(truncRes.bodyText).toContain('event: error');
      expect(truncRes.bodyText).toContain('message_stop');

      const preHeaderPanic = getCompiledDataPlane().httpRoutes.anthropicMessages.renderHostError({ kind: 'panic', error: new Error('pre-header crash') })['inbound.http.response'];
      expect(preHeaderPanic.head.status).toBe(500);
      expect(preHeaderPanic.body).toMatchObject({
        kind: 'json',
        value: { type: 'error', error: { message: 'pre-header crash' } },
      });
      const transportPanic = getCompiledDataPlane().httpRoutes.anthropicMessages.renderHostError({ kind: 'panic', error: new HttpTransportError(new Error('dial reset')) })['inbound.http.response'];
      expect(transportPanic.head.status).toBe(502);
    });
  });

  it('rewrites prior search citations and returns dated hits with Messages request shaping enabled', async () => {
    const { env, model } = await searchEnv({ anthropicMessagesStripBillingAttribution: true, inlineSystem: 'rewrite-all' });
    const searchCalls: WebSearchBackendRequest[] = [];
    const customServices = {
      ...env.services,
      localWebSearch: createLocalWebSearchStub(env.repo, {
        search: async request => {
          searchCalls.push(request);
          return {
            type: 'ok',
            results: [{
              url: 'https://floway.example/guide/v1/docs', title: 'Floway Docs', pageAge: '2026-12-01',
              content: [{ type: 'text', text: request.query }],
            }, {
              url: 'https://floway.example/other', title: 'Other', content: [],
            }],
          };
        },
      }),
    };

    let observedUpstreamPayload: AnthropicMessagesPayload | undefined;
    let observedUpstreamBeta: readonly string[] | undefined;
    const res = await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (req, scope) => {
          observedUpstreamPayload = req.payload as AnthropicMessagesPayload;
          observedUpstreamBeta = req.anthropicBeta;
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            for (const event of searchCallsInTurn(['Floway docs'])) yield ok(event);
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, customServices, {
      headers: [['content-type', 'application/json'], ['anthropic-beta', 'claude-code-20250219,fast-mode-2026-02-01']],
      body: jsonBody({
        model,
        max_tokens: 64,
        system: 'x-anthropic-billing-header: cch=abcdef12;\nReal system prompt',
        tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 2, allowed_domains: ['floway.example/guide/*/docs'] }],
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
                citations: [
                  {
                    type: 'web_search_result_location',
                    url: 'https://old.example',
                    title: 'Old',
                    encrypted_index: encodeWebSearchCitationPayload({ search_result_index: 0, start_block_index: 0, end_block_index: 0 }),
                    cited_text: 'old',
                  },
                  {
                    type: 'web_search_result_location',
                    url: 'https://old.example',
                    title: 'Old',
                    encrypted_index: Buffer.from('{"search_result_index":0.0,"start_block_index":0.0,"end_block_index":0.0}').toString('base64url'),
                    cited_text: 'old raw',
                  },
                ],
              },
            ],
          },
        ],
      }),
    }));

    expect(res.status).toBe(200);
    expect(searchCalls).toMatchObject([{ query: 'Floway docs', allowedDomains: ['floway.example'] }]);
    // Billing attribution stripped, beta stripped, thinking preserved, mid-conv system rewritten
    expect(observedUpstreamBeta).toEqual(['fast-mode-2026-02-01']);
    expect(observedUpstreamPayload?.system).toBe('Real system prompt');
    expect(observedUpstreamPayload?.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
    expect(observedUpstreamPayload?.messages[1]?.role).toBe('user');
    const priorAnswer = observedUpstreamPayload?.messages.find(message => message.role === 'assistant');
    expect(priorAnswer?.content).toContainEqual(expect.objectContaining({
      type: 'text',
      citations: ['old', 'old raw'].map(cited_text => expect.objectContaining({
        type: 'search_result_location', search_result_index: 0, cited_text,
      })),
    }));
    expect((observedUpstreamPayload?.tools?.[0] as { input_schema?: unknown }).input_schema).toBeDefined();

    const { content } = JSON.parse(res.bodyText) as { content: Array<{ type: string }> };
    expect(content.find(block => block.type === 'web_search_tool_result')).toMatchObject({
      tool_use_id: 'srvtoolu_ws_0',
      content: [{
        type: 'web_search_result',
        url: 'https://floway.example/guide/v1/docs',
        page_age: '2026-12-01',
        encrypted_content: encodeWebSearchResultPayload({ content: [{ type: 'text', text: 'Floway docs' }] }),
      }],
    });
  });

  // https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
  it.each([
    { type: 'web_search_20250305', input: { query: '  Floway docs  ' }, deltas: [] },
    { type: 'web_search_20260209', input: { query: 'draft' }, deltas: ['{"query":"Floway', ' docs"}'] },
    { type: 'web_search_20260318', input: {}, deltas: ['{"query":"Floway docs"}'] },
    { type: 'web_search_20260318', input: { query: 'draft' }, deltas: ['{"query":'], invalid: true },
    { type: 'web_search_future', input: {}, deltas: ['{"query":"Floway docs"}'] },
  ])('dispatches only valid Messages searches to Tavily for $type with deltas $deltas', async ({ type, input, deltas, invalid }) => {
    const { env, model } = await searchEnv();
    await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'tvly-test' } });
    const tools = [{
      name: 'web_search', type, allowed_domains: ['example.com/docs'],
      ...(type === 'web_search_20260318' ? { response_inclusion: 'excluded' } : {}),
    }];
    const url = 'https://example.com/docs/intro';
    const requests: Request[] = [];
    let sentTools: unknown;
    const response = await withMockedFetch(request => {
      requests.push(request);
      return Response.json({ results: [{ url, title: 'Floway', content: 'Guide' }] });
    }, async () => await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (req, scope) => {
          sentTools = req.payload.tools;
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            const events = makeAnthropicEvents();
            yield ok(events[0]!);
            yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'web_search', input } });
            for (const partial_json of deltas) yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } });
            yield ok({ type: 'content_block_stop', index: 0 });
            for (const event of events.slice(-2)) yield ok(event);
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
      body: jsonBody({ model, max_tokens: 64, tools, messages: [{ role: 'user', content: 'Search' }] }),
    })));
    expect(response.status, response.bodyText).toBe(200);
    const body = JSON.parse(response.bodyText);
    if (type === 'web_search_future' || invalid) {
      if (invalid) {
        expect(body.content).toContainEqual(expect.objectContaining({
          type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error', error_code: 'invalid_tool_input' },
        }));
      } else expect(sentTools).toEqual(tools);
      expect(requests).toEqual([]);
      expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
      return;
    }
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.url).toBe('https://api.tavily.com/search');
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer tvly-test');
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(await request.json()).toEqual({ query: 'Floway docs', max_results: 10, include_domains: ['example.com'] });
    expect(sentTools).toMatchObject([{ name: 'web_search', input_schema: { required: ['query'], properties: { query: { type: 'string' } } } }]);
    expect(body.stop_reason).toBe('pause_turn');
    expect(body.content).toMatchObject([
      { type: 'redacted_thinking' },
      { type: 'server_tool_use', id: 'srvtoolu_1', input: { query: 'Floway docs' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url }] },
    ]);
    expect(body.usage.server_tool_use.web_search_requests).toBe(1);
    expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ backend: 'tavily', action: 'search', requests: 1 }]);
  });

  it('counts skipped searches toward max_uses without reporting backend usage', async () => {
    const { env, model } = await searchEnv();
    const execute = vi.fn(async () => ({ outcomes: [{ operationId: 0, status: 'skipped' as const }] }));
    const localWebSearch = { ...createLocalWebSearchStub(env.repo, {}), createSession: () => ({ execute }) };
    const response = await withSearchCalls(['skipped', 'over budget'], () =>
      runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, { ...env.services, localWebSearch }, {
        body: jsonBody({
          model, max_tokens: 64,
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
          messages: [{ role: 'user', content: 'search' }],
        }),
      }));
    expect(response.status, response.bodyText).toBe(200);
    expect(execute).toHaveBeenCalledOnce();
    const body = JSON.parse(response.bodyText);
    expect(body.usage.server_tool_use?.web_search_requests ?? 0).toBe(0);
    expect(body.content).toMatchObject([
      { type: 'redacted_thinking' },
      { type: 'server_tool_use', id: 'srvtoolu_ws_0' },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_ws_0', content: [] },
      { type: 'server_tool_use', id: 'srvtoolu_ws_1' },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_ws_1', content: { error_code: 'max_uses_exceeded' } },
    ]);
  });

  it('cancels in-flight Messages search without publishing an unavailable result or dispatching the next search', async () => {
    const { env, model } = await searchEnv();
    const controller = new AbortController();
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const queries: string[] = [];
    const services = {
      ...env.services,
      localWebSearch: createLocalWebSearchStub(env.repo, {
        search: async ({ query, signal }) => {
          queries.push(query);
          started.resolve(signal);
          if (signal && !signal.aborted) {
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          }
          return { type: 'error', error: { code: 'unavailable' } };
        },
      }),
    };
    await withSearchCalls(['slow', 'later'], async () => {
      const pending = runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, services, {
        body: jsonBody({
          model, stream: true, max_tokens: 64, tools: [{ type: 'web_search_20250305', name: 'web_search' }],
          messages: [{ role: 'user', content: 'search' }],
        }),
      }, { signal: controller.signal });
      const signal = await started.promise;
      expect(signal?.aborted).toBe(false);
      controller.abort('client disconnected');
      const response = await pending;
      expect(signal?.aborted).toBe(true);
      expect(queries).toEqual(['slow']);
      expect(response.bodyText).not.toContain('web_search_tool_result');
    });
  });

  it('counts failed searches toward max_uses but only bills backend requests', async () => {
    const { env, model } = await searchEnv();
    const queries: string[] = [];
    const services = {
      ...env.services,
      localWebSearch: createLocalWebSearchStub(env.repo, {
        search: async ({ query }) => {
          queries.push(query);
          return query === 'empty' ? { type: 'ok', results: [] } : { type: 'error', error: { code: 'too_many_requests' } };
        },
      }),
    };
    const response = await withSearchCalls(['empty', 'rate limited', ' ', 'over budget'], () =>
      runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, services, {
        body: jsonBody({
          model, max_tokens: 64,
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
          messages: [{ role: 'user', content: 'search' }],
        }),
      }));
    expect(response.status, response.bodyText).toBe(200);
    expect(queries).toEqual(['empty', 'rate limited']);
    expect(JSON.parse(response.bodyText)).toMatchObject({
      stop_reason: 'pause_turn',
      usage: { server_tool_use: { web_search_requests: 2 } },
      content: [
        { type: 'redacted_thinking', data: expect.any(String) },
        { type: 'server_tool_use', id: 'srvtoolu_ws_0' },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_ws_0', content: [] },
        { type: 'server_tool_use', id: 'srvtoolu_ws_1' },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_ws_1', content: { error_code: 'too_many_requests' } },
        { type: 'server_tool_use', id: 'srvtoolu_ws_2' },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_ws_2', content: { error_code: 'invalid_tool_input' } },
        { type: 'server_tool_use', id: 'srvtoolu_ws_3' },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_ws_3', content: { error_code: 'max_uses_exceeded' } },
      ],
    });
  });

  it.each([
    { max_uses: rawJsonNumber('1.0000000000000001') },
    { allowed_domains: 'example.com' },
    { allowed_domains: [] },
    { blocked_domains: [23] },
    { allowed_domains: ['   '] },
    { blocked_domains: ['example.com', 'https://example.org'] },
    { allowed_domains: ['*.example.com'] },
    { allowed_domains: ['example.com:443'] },
    { blocked_domains: ['example.com/path?query'] },
    { allowed_domains: ['example.com'], blocked_domains: ['example.org'] },
  ])('rejects invalid web search tool settings %j', async settings => {
    const { env, model } = await searchEnv();
    const response = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
      body: jsonBody({
        model,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Search' }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', ...settings }],
      }),
    });
    expect(response.status).toBe(400);
    expect(JSON.parse(response.bodyText)).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
  });

  it('counts only the current user turn, including paused searches, tool-result continuations, and excluded tool_choice', async () => {
    const { env, model } = await searchEnv();
    const search = vi.fn(async () => ({ type: 'ok' as const, results: [] }));
    const services = {
      ...env.services,
      localWebSearch: createLocalWebSearchStub(env.repo, { search }),
    };
    const ask = { role: 'user', content: 'Search' };
    const call = { type: 'server_tool_use', id: 'srvtoolu_old', name: 'web_search', input: { query: 'old' } };
    const result = { type: 'web_search_tool_result', tool_use_id: call.id, content: [] };
    const previous = { role: 'assistant', content: [call, result] };
    const resume = async (messages: unknown[], tool_choice?: unknown) => {
      const response = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, services, {
        body: jsonBody({
          model,
          max_tokens: 64,
          messages,
          tool_choice,
          tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: rawJsonNumber('1.0') }, { name: 'calendar', input_schema: { type: 'object' } }],
        }),
      });
      expect(response.status, response.bodyText).toBe(200);
      return response.bodyText;
    };
    await withSearchCalls(['next'], async () => {
      expect(await resume([ask, previous])).toContain('max_uses_exceeded');
      const failed = { ...result, content: { type: 'web_search_tool_result_error', error_code: 'too_many_requests' } };
      expect(await resume([ask, { role: 'assistant', content: [call, failed] }])).toContain('max_uses_exceeded');
      const combined = { role: 'assistant', content: [call, result, { type: 'tool_use', id: 'toolu_c', name: 'calendar', input: {} }] };
      const calendar = { type: 'tool_result', tool_use_id: 'toolu_c', content: 'today' };
      expect(await resume([ask, combined, { role: 'user', content: [calendar] }])).toContain('max_uses_exceeded');
      const excludedResponse = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, services, {
        body: jsonBody({
          model,
          max_tokens: 64,
          messages: [ask],
          tool_choice: { type: 'tool', name: 'calendar' },
          tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: rawJsonNumber('1.0') }, { name: 'calendar', input_schema: { type: 'object' } }],
        }),
      });
      expect(excludedResponse.status, excludedResponse.bodyText).toBe(500);
      expect(JSON.parse(excludedResponse.bodyText)).toMatchObject({ type: 'error', error: { type: 'api_error' } });
      expect(search).not.toHaveBeenCalled();
      const fresh = { role: 'user', content: [calendar, { type: 'text', text: 'Search again' }] };
      expect(await resume([ask, combined, fresh])).not.toContain('max_uses_exceeded');
      const caller = { type: 'code_execution_20260120', tool_id: 'srvtoolu_code' };
      expect(await resume([ask, { role: 'assistant', content: [{ ...call, caller }, { ...failed, caller }] }])).not.toContain('max_uses_exceeded');
      expect(await resume([ask, { role: 'assistant', content: [call, result, { type: 'text', text: 'Done' }] }, ask])).not.toContain('max_uses_exceeded');
      expect(search).toHaveBeenCalledTimes(3);
    });
    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (_req, scope) => {
          const events = makeAnthropicEvents('Kept answer');
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok(events[0]!);
            yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_ws_0', name: 'web_search', input: {} } });
            yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"blocked"}' } });
            yield ok({ type: 'content_block_stop', index: 0 });
            yield ok({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: null } });
            yield ok({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Kept answer' } });
            yield ok({ type: 'content_block_stop', index: 1 });
            yield ok({ ...(events[4] as Extract<AnthropicMessagesStreamEventEx, { type: 'message_delta' }>), delta: { container: null, stop_reason: 'tool_use', stop_details: null, stop_sequence: null } });
            yield ok(events[5]!);
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const kept = await resume([ask], { type: 'none' });
      expect(JSON.parse(kept)).toMatchObject({
        stop_reason: 'end_turn',
        content: expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Kept answer' })]),
      });
      expect(kept).not.toContain('web_search');
    });
  });

  it('routes count_tokens natively and via Gemini translation without billing usage rows', async () => {
    const env = createTestPipelineEnv();
    let translatedTools: unknown;
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_native', sortOrder: 0 }), [
      makeTestUpstreamModel({ id: 'claude-native', endpoints: { anthropicMessages: {} } }),
    ]);
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gemini', sortOrder: 1 }), [
      makeTestUpstreamModel({ id: 'gemini-only', endpoints: { geminiGenerateContent: {} } }),
    ]);

    await withUpstreamHandlers({
      custom: {
        anthropicMessagesCountTokens: async () => ({
          response: operationOk({ status: 200, headers: [['x-count', 'native']] }, { input_tokens: 42 }),
        }),
        geminiGenerateContentCountTokens: async req => {
          translatedTools = req.payload.tools;
          return { response: operationOk({ status: 200, headers: [] }, { totalTokens: 77 }) };
        },
      },
    }, async () => {
      const nativeRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessagesCountTokens, env.services, {
        url: 'http://localhost/v1/messages/count_tokens',
        body: jsonBody({ model: 'claude-native', messages: [{ role: 'user', content: 'hello' }] }),
      });
      expect(nativeRes.status).toBe(200);
      expect(JSON.parse(nativeRes.bodyText)).toEqual({ input_tokens: 42 });

      const translatedRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessagesCountTokens, env.services, {
        url: 'http://localhost/v1/messages/count_tokens',
        body: jsonBody({
          model: 'gemini-only',
          tools: [{ type: 'web_search_20260209', name: 'web_search' }],
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(translatedRes.status).toBe(200);
      expect(JSON.parse(translatedRes.bodyText)).toEqual({ input_tokens: 77 });
      expect(translatedTools).toMatchObject([{ functionDeclarations: [{ name: 'web_search' }] }]);
    });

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

    const res = await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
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
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
      headers: [['content-type', 'application/json'], ['user-agent', 'ai-sdk-anthropic/4.0.71']],
      body: jsonBody({ model: 'gpt-via-anth', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.bodyText) as { content: Array<{ type: string; text?: string }> };
    expect(body.content.some(b => b.type === 'text' && b.text === 'translated reply')).toBe(true);
    // Usage billed once in the OpenAI Chat Completions target pipeline.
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
    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (req, scope) => {
          dialed.push(req.upstream.id);
          if (failFirst && req.upstream.id === 'up_a') {
            return {
              response: protocolError(
                503,
                { type: 'error', error: { type: 'overloaded_error', message: 'retry' } },
                [['retry-after', '5']],
              ),
            };
          }
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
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
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      const turn1 = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, messages: [{ role: 'user', content: 'turn 1' }] }),
      });
      expect(turn1.status).toBe(200);
      expect(dialed).toEqual(['up_a', 'up_b']);
      const assistantMsg = JSON.parse(turn1.bodyText) as { content: unknown[] };

      // Turn 2 carries affinity stamped for up_b: should dial up_b FIRST even though up_a has lower sortOrder.
      failFirst = false;
      dialed.length = 0;
      const turn2 = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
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

    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (_req, scope) => {
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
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
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      vi.useFakeTimers();
      try {
        const resPromise = runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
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

  it('serializes interleaved content blocks for any User-Agent when clientSettings.streamItemSerialization is always', async () => {
    const env = createTestPipelineEnv({
      auth: {
        clientSettings: resolveClientSettings({
          key: { streamItemSerialization: 'always' },
        }),
      },
    });
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (_req, scope) => {
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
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
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        headers: [['content-type', 'application/json'], ['user-agent', 'custom-client/1.0']],
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(res.status).toBe(200);
      const firstDelta = res.bodyText.indexOf('"text":"first"');
      const secondDelta = res.bodyText.indexOf('"text":"second"');
      expect(firstDelta).toBeGreaterThan(-1);
      expect(secondDelta).toBeGreaterThan(firstDelta);
    });
  });

  it('stamps a Floway msg_ response id on message_start across streaming, non-streaming, and dumps without mutating other events', async () => {
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/messages', headers: [] },
      Date.now(),
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'claude-sonnet-4', endpoints: { anthropicMessages: {} } }),
    ]);

    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (_req, scope) => {
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            for (const event of makeAnthropicEvents('stamped')) yield ok(event);
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const sseRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(sseRes.status).toBe(200);
      const parsedFrames = sseRes.bodyText
        .split('\n\n')
        .filter(block => block.includes('data: '))
        .map(block => JSON.parse(block.split('\n').find(line => line.startsWith('data: '))!.slice('data: '.length)) as Record<string, unknown>);
      const messageStart = parsedFrames.find(frame => frame.type === 'message_start') as { message: { id: string } };
      expect(messageStart.message.id).toMatch(/^msg_[0-9a-f]{24}$/);
      expect(messageStart.message.id).not.toBe('msg_test_1');
      expect(parsedFrames.filter(frame => frame.type !== 'message_start').every(frame => !('id' in frame))).toBe(true);

      await dump.writeCaptured({
        status: 200,
        headers: [['content-type', 'text/event-stream']],
        rawCaptured: true,
        bytes: new Uint8Array(),
        payloadBytes: 0,
        streamError: null,
      });
      const storedBody = baseEnv.dumpStubs.stored[0]!.record.response.body;
      expect(storedBody.type).toBe('stream');
      if (storedBody.type === 'stream') {
        const dumpedStart = storedBody.events.find(e => e.frame.type === 'event' && (e.frame.event as { type?: string }).type === 'message_start');
        expect((dumpedStart?.frame.type === 'event' ? (dumpedStart.frame.event as { message: { id: string } }).message.id : null)).toBe(messageStart.message.id);
      }

      const jsonEnv = createTestPipelineEnv({ repo: baseEnv.repo });
      const jsonRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, jsonEnv.services, {
        body: jsonBody({ model: 'claude-sonnet-4', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(jsonRes.status).toBe(200);
      const parsedJson = JSON.parse(jsonRes.bodyText) as { id: string };
      expect(parsedJson.id).toMatch(/^msg_[0-9a-f]{24}$/);
      expect(parsedJson.id).not.toBe('msg_test_1');
      expect(parsedJson.id).not.toBe(messageStart.message.id);
    });
  });

  it('rewrites Anthropic top-level system and inline system roles to user when instructionRole is user', async () => {
    const rewriteAllOptions = stubUpstreamOptions({ instructionRole: 'user', inlineSystem: 'keep' });
    const user = { role: 'user' as const, content: 'hello' };
    const system = [{ type: 'text' as const, text: 'base rules', cache_control: { type: 'ephemeral' as const }, citations: null }];
    const toolResult = { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'toolu_1', content: 'result' }] };
    const topLevelPayload: AnthropicMessagesPayload = {
      max_tokens: 1,
      system,
      messages: [user, { role: 'system', content: 'inline rules' }, toolResult],
    };
    expect(applyAnthropicRoleCompatibility(topLevelPayload, rewriteAllOptions)).toEqual({
      ...topLevelPayload,
      system: '',
      messages: [
        { role: 'user', content: system },
        user,
        { role: 'user', content: 'inline rules' },
        toolResult,
      ],
    });

    // User-first conversation without top-level system keeps system omitted.
    const userFirstPayload: AnthropicMessagesPayload = {
      max_tokens: 1,
      messages: [user, { role: 'system', content: 'inline rules' }],
    };
    expect(applyAnthropicRoleCompatibility(userFirstPayload, rewriteAllOptions)).toEqual({
      ...userFirstPayload,
      messages: [user, { role: 'user', content: 'inline rules' }],
    });

    // Leading inline system message emits an empty top-level system field.
    const inlineFirstPayload: AnthropicMessagesPayload = {
      max_tokens: 1,
      messages: [{ role: 'system', content: 'inline rules' }, user],
    };
    expect(applyAnthropicRoleCompatibility(inlineFirstPayload, rewriteAllOptions)).toEqual({
      ...inlineFirstPayload,
      system: '',
      messages: [{ role: 'user', content: 'inline rules' }, user],
    });

    // LazyText top-level system stays lazy without unspilling.
    const lazySystem = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'anth-sys-1',
        encoding: 'utf8',
        rawByteLength: 10,
        textByteLength: 10,
        jsonEscapedByteLength: 10,
      },
    }]);
    const lazyResult = applyAnthropicRoleCompatibility<TextValue>(
      { max_tokens: 1, system: lazySystem, messages: [user] },
      stubUpstreamOptions({ instructionRole: 'user', inlineSystem: 'rewrite-disallowed' }),
    );
    expect(lazyResult.system).toBe('');
    expect(lazyResult.messages[0]?.role).toBe('user');
    expect(isLazyText(lazyResult.messages[0]?.content)).toBe(true);

    // End-to-end check through composed Anthropic Messages route.
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_anth_user_role' }), [
      makeTestUpstreamModel({
        id: 'claude-user-role',
        endpoints: { anthropicMessages: {} },
        options: rewriteAllOptions,
      }),
    ]);
    let observedPayload: AnthropicMessagesPayload | undefined;
    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (req, scope) => {
          observedPayload = req.payload as AnthropicMessagesPayload;
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            for (const event of makeAnthropicEvents('ok')) yield ok(event);
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.anthropicMessages, env.services, {
        body: jsonBody({
          model: 'claude-user-role',
          max_tokens: 16,
          system: 'base rules',
          messages: [
            { role: 'user', content: 'hello' },
            { role: 'system', content: 'inline rules' },
          ],
        }),
      });
      expect(res.status).toBe(200);
    });
    expect(observedPayload?.system).toBe('');
    expect(observedPayload?.messages).toEqual([
      { role: 'user', content: 'base rules' },
      { role: 'user', content: 'hello' },
      { role: 'user', content: 'inline rules' },
    ]);
  });
});

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../../../src/data-plane/http/serve-pipeline-http.ts';
import type { ModelCandidate } from '../../../../../src/data-plane/models/resolution.ts';
import { createAnthropicMessagesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/body.ts';
import {
  chatOperationFacts,
  type ChatBodyPipeline,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createGeminiGenerateContentBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/body.ts';
import { createOpenAIChatCompletionsBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import { createOpenAIChatCompletionsHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/http.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { localWebSearchQueryEntry } from '../../../../../src/data-plane/pipelines/search/local-web-search/operation.ts';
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
import type { AliasRules, ModelEndpoints, ProtocolStreamError } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import {
  decodeOpenAIChatCompletionsStream,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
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
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamPipelines,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = 'ab'.repeat(32);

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

const buildApiKey = (userId: number, overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_oai_chat',
  userId,
  name: 'oai-chat',
  key: 'sk-oai-chat',
  serverSecret: SERVER_SECRET,
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
  openaiResponsesRetentionSeconds: 0,
  ...overrides,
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

const createChatProviderPipeline = (
  handler: (
    facts: {
      readonly upstream: { readonly id: string };
      readonly model: UpstreamModel;
      readonly payload: OpenAIChatCompletionsPayloadEx;
      readonly signal: AbortSignal;
    },
    emit: {
      readonly stream: (
        gen: (signal: AbortSignal) => AsyncGenerator<Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>, void, unknown>,
        headers?: HttpHeaders,
      ) => { readonly http: HttpResponseFact; readonly outcome: UpstreamOutcome<'openaiChatCompletions'> };
      readonly error: (status: number, body: Record<string, unknown> | string, headers?: HttpHeaders) => {
        readonly http: HttpResponseFact;
        readonly outcome: UpstreamOutcome<'openaiChatCompletions'>;
      };
    },
  ) => Promise<{ readonly http: HttpResponseFact | null; readonly outcome: UpstreamOutcome<'openaiChatCompletions'>; readonly usageModelKey?: string }>,
): UpstreamPipeline<'openaiChatCompletions'> =>
  upstreamOperationFacts<'openaiChatCompletions'>().compose('stub:openai-chat-completions', {
    entry: upstreamEntrySlots<'openaiChatCompletions'>(),
    exit: upstreamExitSlots<'openaiChatCompletions'>(),
    stages: [],
    ending: upstreamOperationFacts<'openaiChatCompletions'>().defineStage({
      name: 'stub:openai-chat-completions:dial',
      request: { needs: upstreamEntrySlots<'openaiChatCompletions'>() },
      return: { provides: upstreamExitSlots<'openaiChatCompletions'>() },
      execute: async (facts, scope) => await handler({ ...facts, signal: scope.signal }, {
        stream: (gen, headers = []) => ({
          http: { status: 200, headers, body: null, startedAt: performance.now() },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(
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

const createGeminiProviderPipeline = (
  handler: (
    gen: (signal: AbortSignal) => AsyncGenerator<Result<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>, void, unknown>,
  ) => AsyncGenerator<Result<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>, void, unknown>,
): UpstreamPipeline<'geminiGenerateContent'> =>
  upstreamOperationFacts<'geminiGenerateContent'>().compose('stub:gemini-generate-content', {
    entry: upstreamEntrySlots<'geminiGenerateContent'>(),
    exit: upstreamExitSlots<'geminiGenerateContent'>(),
    stages: [],
    ending: upstreamOperationFacts<'geminiGenerateContent'>().defineStage({
      name: 'stub:gemini-generate-content:dial',
      request: { needs: upstreamEntrySlots<'geminiGenerateContent'>() },
      return: { provides: upstreamExitSlots<'geminiGenerateContent'>() },
      execute: async (_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: performance.now() },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>(
            producer => handler(async function* () {
              void producer.signal;
            }),
          ),
        },
      }),
    }),
  });

const createAnthropicProviderPipeline = (
  handler: () => AsyncGenerator<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>, void, unknown>,
): UpstreamPipeline<'anthropicMessages'> =>
  upstreamOperationFacts<'anthropicMessages'>().compose('stub:anthropic-messages', {
    entry: upstreamEntrySlots<'anthropicMessages'>(),
    exit: upstreamExitSlots<'anthropicMessages'>(),
    stages: [],
    ending: upstreamOperationFacts<'anthropicMessages'>().defineStage({
      name: 'stub:anthropic-messages:dial',
      request: { needs: upstreamEntrySlots<'anthropicMessages'>() },
      return: { provides: upstreamExitSlots<'anthropicMessages'>() },
      execute: async (_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: performance.now() },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(
            () => handler(),
          ),
        },
      }),
    }),
  });

const setupChatApp = async (options: {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly models: ReadonlyArray<{
    readonly upstreamId: string;
    readonly modelId: string;
    readonly endpoints?: ModelEndpoints;
    readonly enabledFlags?: readonly FlagId[];
  }>;
  readonly alias?: { readonly name: string; readonly targetModelId: string; readonly rules?: AliasRules };
  readonly encode?: { readonly maxCollectionBytes?: number; readonly keepAliveIntervalMs?: number };
}) => {
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();
  const user: User = (await repo.users.getById(1))!;
  const apiKey = buildApiKey(user.id);
  await repo.apiKeys.save(apiKey);

  const byUpstream = new Map<string, UpstreamModel[]>();
  for (const item of options.models) {
    const list = byUpstream.get(item.upstreamId) ?? [];
    list.push({
      id: item.modelId,
      upstreamModelId: item.modelId,
      limits: { max_output_tokens: 1024 },
      kind: 'chat',
      endpoints: item.endpoints ?? { openaiChatCompletions: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: item.enabledFlags ?? [],
    });
    byUpstream.set(item.upstreamId, list);
  }
  let sortOrder = 0;
  for (const [upstreamId, models] of byUpstream) {
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: upstreamId, name: upstreamId, sortOrder: sortOrder++ }),
      modelsWrite: {
        models: models.map(model => ({ model, source: 'auto' as const })),
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });
  }
  if (options.alias !== undefined) {
    await repo.modelAliases.insert({
      id: 'alias_1',
      name: options.alias.name,
      kind: 'chat',
      selection: 'first-available',
      displayName: null,
      visibleInModelsList: true,
      targets: [{ target_model_id: options.alias.targetModelId, rules: options.alias.rules ?? {} }],
      announcedMetadata: null,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  }

  const unusedBody = <Op extends ChatTargetApi>(op: Op): ChatBodyPipeline<Op> => {
    const space = chatOperationFacts<Op>();
    return space.compose(`unused:${op}`, {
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
        name: `unused:${op}:ending`,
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
        execute: async () => { throw new Error(`unexpected ${op} invocation`); },
      }),
    });
  };
  const unusedResponses = unusedBody('openaiResponses');

  const bodies: {
    anthropic?: ReturnType<typeof createAnthropicMessagesBodyPipeline>;
    gemini?: ReturnType<typeof createGeminiGenerateContentBodyPipeline>;
  } = {};
  const chatBody = createOpenAIChatCompletionsBodyPipeline({
    plugins: options.plugins,
    targets: {
      anthropicMessages: () => bodies.anthropic!,
      openaiResponses: () => unusedResponses,
      geminiGenerateContent: () => bodies.gemini!,
    },
  });
  bodies.anthropic = createAnthropicMessagesBodyPipeline({
    plugins: options.plugins,
    targets: {
      openaiChatCompletions: () => chatBody,
      openaiResponses: () => unusedResponses,
      geminiGenerateContent: () => bodies.gemini!,
    },
    subRequests: { localWebSearchQuery: localWebSearchQueryEntry },
  });
  bodies.gemini = createGeminiGenerateContentBodyPipeline({
    plugins: options.plugins,
    targets: {
      openaiChatCompletions: () => chatBody,
      anthropicMessages: () => bodies.anthropic!,
      openaiResponses: () => unusedResponses,
    },
  });

  const httpPipeline = createOpenAIChatCompletionsHttpPipeline({
    body: chatBody,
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
  app.post('/v1/chat/completions', c => servePipelineHttp(c, {
    entry,
    panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiChatCompletions.panicResponse,
    plugins: options.plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
    repo,
    runtimeLocation: 'TEST',
    waitUntil: bg.waitUntil,
  }));

  return { app, repo, dumpStubs, flush, takeBackgroundErrors };
};

describe('chat/openai-chat-completions pipeline', () => {
  it('streams SSE with keepalive comment, includeUsageChunk gating, [DONE], usage & performance recording, and dump frames', async () => {
    const receivedPayloads: OpenAIChatCompletionsPayloadEx[] = [];
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiChatCompletions: createChatProviderPipeline(async ({ payload }, emit) => {
          receivedPayloads.push(payload);
          return emit.stream(async function* () {
            await new Promise(resolve => setTimeout(resolve, 25));
            yield {
              ok: true,
              value: {
                id: 'chatcmpl-1',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-4o',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }],
              },
            };
            yield {
              ok: true,
              value: {
                id: 'chatcmpl-1',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-4o',
                choices: [{ index: 0, delta: { content: ' world' }, finish_reason: 'stop' }],
              },
            };
            yield {
              ok: true,
              value: {
                id: 'chatcmpl-1',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-4o',
                choices: [],
                usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
              },
            };
          }, [['x-upstream-trace', 'trace-1']]);
        }),
      }),
    };

    const { app, repo, dumpStubs, flush } = await setupChatApp({
      plugins,
      models: [{ upstreamId: 'up-1', modelId: 'gpt-4o' }],
      encode: { keepAliveIntervalMs: 10 },
    });

    // Without include_usage: usage chunk stripped on wire, keepalive comment emitted, billing still recorded.
    const res1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('x-upstream-trace')).toBe('trace-1');
    const text1 = await res1.text();
    expect(text1).toContain(': keepalive\n\n');
    expect(text1).toContain('"content":"hello"');
    expect(text1).not.toContain('"choices":[]');
    expect(text1).toContain('data: [DONE]\n\n');
    expect(receivedPayloads[0]?.stream_options?.include_usage).toBe(true);

    await flush();
    const usages = await repo.usage.listAll();
    expect(usages).toHaveLength(1);
    expect(tokenCountsFromUsage(usages[0]!)).toEqual({ input: 10, output: 4 });
    const perfs = await repo.performance.listAll();
    expect(perfs).toHaveLength(1);
    expect(perfs[0]).toMatchObject({ operation: 'chat', requests: 1, errorsNoOutput: 0 });
    expect(dumpStubs.stored[0]?.record.meta.ttftMs).toBeGreaterThanOrEqual(0);
    expect(dumpStubs.stored[0]?.record.response.body.type).toBe('stream');

    // With include_usage: true: usage chunk appears on wire.
    const res2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const text2 = await res2.text();
    expect(text2).toContain('"choices":[]');
    expect(text2).toContain('"prompt_tokens":10');
    await flush();
  });

  it('applies #799 role compatibility, vendor-deepseek/qwen/mistral normalizers, forced-tool-choice, empty tools, prompt_cache_key strip, and #801 safe usage normalization', async () => {
    const seen: Record<string, OpenAIChatCompletionsPayloadEx> = {};
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiChatCompletions: createChatProviderPipeline(async ({ model, payload }, emit) => {
          seen[model.id] = payload;
          return emit.stream(async function* () {
            yield {
              ok: true,
              value: {
                id: 'c-vendor',
                object: 'chat.completion.chunk',
                created: 1,
                model: model.id,
                choices: [{
                  index: 0,
                  delta: { role: 'assistant', reasoning_content: 'thought', content: 'answer' },
                  finish_reason: 'stop',
                }],
                // Inconsistent cached tokens > prompt_tokens AND flat DeepSeek cache + reasoning_tokens on choice chunk.
                usage: {
                  prompt_tokens: 5,
                  completion_tokens: 3,
                  total_tokens: 8,
                  prompt_cache_hit_tokens: 12,
                  reasoning_tokens: 2,
                } as unknown as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>,
              },
            };
          });
        }),
      }),
    };

    const { app, repo, flush } = await setupChatApp({
      plugins,
      models: [
        {
          upstreamId: 'up-ds',
          modelId: 'deepseek-r1',
          enabledFlags: [
            'rewrite-all-system-to-user',
            'disable-reasoning-on-forced-tool-choice',
            'empty-tools-tool-choice-none',
            'strip-prompt-cache-key',
            'vendor-deepseek',
          ],
        },
        {
          upstreamId: 'up-qw',
          modelId: 'qwen-3',
          enabledFlags: ['disable-reasoning-on-forced-tool-choice', 'vendor-qwen'],
        },
        {
          upstreamId: 'up-ms',
          modelId: 'mistral-large',
          enabledFlags: ['vendor-mistral'],
        },
      ],
    });

    // DeepSeek: #799 rewrite, forced tool choice -> thinking disabled, json_schema -> json_object, strip prompt_cache_key, inbound reasoning_content -> reasoning_text, #801 safe degradation.
    const dsRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-r1',
        messages: [
          { role: 'system', content: 'be brief' },
          { role: 'assistant', content: 'prev', reasoning_text: 'r1', reasoning_opaque: 'op1' },
          { role: 'user', content: 'go' },
        ],
        tools: [],
        tool_choice: 'required',
        prompt_cache_key: 'cache-k',
        response_format: { type: 'json_schema', json_schema: { name: 'x', schema: {} } },
      }),
    });
    expect(dsRes.status).toBe(200);
    const dsJson = await dsRes.json() as { choices: Array<{ message: { content: string; reasoning_text?: string } }>; usage: { prompt_tokens: number } };
    expect(dsJson.choices[0]?.message.reasoning_text).toBe('thought');
    expect(dsJson.choices[0]?.message.content).toBe('answer');
    expect(dsJson.usage.prompt_tokens).toBe(17);

    const dsOut = seen['deepseek-r1'] as unknown as Record<string, unknown>;
    expect(dsOut.thinking).toEqual({ type: 'disabled' });
    expect(dsOut.reasoning_effort).toBeUndefined();
    expect(dsOut.tool_choice).toBe('none');
    expect(dsOut.prompt_cache_key).toBeUndefined();
    expect(dsOut.response_format).toEqual({ type: 'json_object' });
    expect((dsOut.messages as Array<{ role: string; reasoning_content?: string; reasoning_opaque?: string }>).map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect((dsOut.messages as Array<{ reasoning_content?: string; reasoning_opaque?: string }>)[2]?.reasoning_content).toBe('r1');
    expect((dsOut.messages as Array<{ reasoning_opaque?: string }>)[2]?.reasoning_opaque).toBeUndefined();

    // Qwen: reasoning_effort: 'none' -> enable_thinking: false.
    const qwRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen-3',
        messages: [{ role: 'user', content: 'hi' }],
        tool_choice: 'required',
      }),
    });
    expect(qwRes.status).toBe(200);
    expect((seen['qwen-3'] as unknown as Record<string, unknown>).enable_thinking).toBe(false);
    expect(seen['qwen-3']?.reasoning_effort).toBeUndefined();

    // Mistral: narrows fields and renames max_completion_tokens -> max_tokens.
    const msRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mistral-large',
        messages: [{ role: 'user', content: 'hi' }],
        max_completion_tokens: 256,
        stream_options: { include_usage: true, continuous_usage_stats: true },
        metadata: { user_id: 'secret' },
      }),
    });
    expect(msRes.status).toBe(200);
    const msOut = seen['mistral-large'] as unknown as Record<string, unknown>;
    expect(msOut.max_tokens).toBe(256);
    expect(msOut.max_completion_tokens).toBeUndefined();
    expect(msOut.metadata).toBeUndefined();
    expect(msOut.stream_options).toEqual({ include_usage: true });

    await flush();
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(3);
  });

  it('detects truncated stream before metering, handles clean stream without tokens, and retains usage on mid-stream abort', async () => {
    let mode: 'truncated' | 'no-usage' | 'abort-after-usage' = 'truncated';

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiChatCompletions: createChatProviderPipeline(async (_facts, emit) => emit.stream(async function* (signal) {
          if (mode === 'truncated') {
            yield {
              ok: true,
              value: {
                id: 'c-trunc',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-4o',
                choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
              },
            };
            yield {
              ok: false,
              error: {
                kind: 'protocol',
                cause: new Error('OpenAI Chat Completions stream ended before [DONE].'),
              },
            };
            return;
          }
          if (mode === 'no-usage') {
            yield {
              ok: true,
              value: {
                id: 'c-nousage',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-4o',
                choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
              },
            };
            return;
          }
          yield {
            ok: true,
            value: {
              id: 'c-abort',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'gpt-4o',
              choices: [{ index: 0, delta: { content: 'part' }, finish_reason: null }],
            },
          };
          yield {
            ok: true,
            value: {
              id: 'c-abort',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'gpt-4o',
              choices: [],
              usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
            },
          };
          await new Promise<void>(resolve => {
            if (signal.aborted) { resolve(); return; }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          yield { ok: false, error: { kind: 'protocol', cause: new Error('aborted') } };
        })),
      }),
    };

    const { app, repo, flush } = await setupChatApp({
      plugins,
      models: [{ upstreamId: 'up-1', modelId: 'gpt-4o' }],
    });

    // 1. Truncated stream (n=2.0 raw number too): terminal Err emitted before metering -> zero billing, perf error.
    mode = 'truncated';
    const resTrunc = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"model":"gpt-4o","n":1.0,"messages":[{"role":"user","content":"hi"}]}',
    });
    expect(resTrunc.status).toBe(502);
    await flush();
    expect(await repo.usage.listAll()).toHaveLength(0);
    expect((await repo.performance.listAll())[0]).toMatchObject({ requests: 1, errorsNoOutput: 1 });

    // 2. Clean completion without usage tokens -> 1 empty-quantities request entry.
    mode = 'no-usage';
    const resNoUsage = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(resNoUsage.status).toBe(200);
    await flush();
    const afterNoUsage = await repo.usage.listAll();
    expect(afterNoUsage).toHaveLength(1);
    expect(afterNoUsage[0]?.requests).toBe(1);

    // 3. Mid-stream abort after usage chunk -> usage retained, aborted perf excluded.
    mode = 'abort-after-usage';
    const abortController = new AbortController();
    const resAbort = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: abortController.signal,
    });
    const reader = resAbort.body!.getReader();
    await reader.read();
    await reader.read();
    abortController.abort('client-disconnected');
    await reader.cancel('client-disconnected');
    await flush();
    const afterAbortUsage = await repo.usage.listAll();
    expect(afterAbortUsage[0]?.requests).toBe(2);
    expect(tokenCountsFromUsage(afterAbortUsage[0]!)).toEqual({ input: 9, output: 3 });
    // Performance had 1 error (truncated) + 1 success (no-usage) = 2; aborted stream excluded.
    const perfsAfterAbort = await repo.performance.listAll();
    expect(perfsAfterAbort[0]?.requests).toBe(2);
  });

  it('supports affinity roundtrip, pairwise translation to Gemini, failover, byte-bound overflow, mid-stream panic, and parse validation', async () => {
    const calls: string[] = [];
    const seenMessages: unknown[] = [];
    let forceOverflow = false;
    let forcePanic = false;

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiChatCompletions: createChatProviderPipeline(async ({ upstream, payload }, emit) => {
          calls.push(upstream.id);
          seenMessages.push(payload.messages);
          if (upstream.id === 'up-fail') {
            return emit.error(500, { error: { type: 'server_error', message: 'boom' } });
          }
          if (forceOverflow) {
            return emit.stream(async function* () {
              yield {
                ok: true,
                value: {
                  id: 'c-big',
                  object: 'chat.completion.chunk',
                  created: 1,
                  model: 'gpt-4o',
                  choices: [{ index: 0, delta: { content: 'x'.repeat(9000) }, finish_reason: 'stop' }],
                },
              };
            });
          }
          if (forcePanic) {
            return emit.stream(async function* () {
              yield {
                ok: true,
                value: {
                  id: 'c-panic',
                  object: 'chat.completion.chunk',
                  created: 1,
                  model: 'gpt-4o',
                  choices: [{ index: 0, delta: { content: 'before' }, finish_reason: null }],
                },
              };
              throw new Error('live upstream panic');
            });
          }
          return emit.stream(async function* () {
            yield {
              ok: true,
              value: {
                id: 'c-aff',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-4o',
                choices: [{
                  index: 0,
                  delta: { content: 'hi', reasoning_opaque: `raw-${upstream.id}` } as unknown as OpenAIChatCompletionsStreamEvent['choices'][number]['delta'],
                  finish_reason: 'stop',
                }],
              },
            };
          });
        }),
        geminiGenerateContent: createGeminiProviderPipeline(async function* () {
          yield {
            ok: true,
            value: {
              candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'from-gemini' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 2, totalTokenCount: 8 },
            },
          };
        }),
      }),
    };

    const { app, repo, flush, takeBackgroundErrors } = await setupChatApp({
      plugins,
      models: [
        { upstreamId: 'up-fail', modelId: 'gpt-4o' },
        { upstreamId: 'up-ok', modelId: 'gpt-4o' },
        { upstreamId: 'up-gem', modelId: 'gemini-only', endpoints: { geminiGenerateContent: {} } },
      ],
      encode: { maxCollectionBytes: 8192 },
    });

    // 1. Parse validation: null prompt_cache_options -> 400.
    const badRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [], prompt_cache_options: null }),
    });
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toEqual({
      error: {
        message: "Invalid 'prompt_cache_options': expected an object when present.",
        type: 'invalid_request_error',
        param: 'prompt_cache_options',
        code: null,
      },
    });

    // 2. Failover from up-fail -> up-ok + affinity wrapping on egress + preferred reordering on Turn 2.
    const turn1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'turn 1' }] }),
    });
    expect(turn1.status).toBe(200);
    const turn1Json = await turn1.json() as { choices: Array<{ message: { content: string; reasoning_opaque: string } }> };
    const wrappedOpaque = turn1Json.choices[0]!.message.reasoning_opaque;
    expect(wrappedOpaque).not.toBe('raw-up-ok');
    expect(calls).toEqual(['up-fail', 'up-ok']);

    calls.length = 0;
    const turn2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [
          { role: 'user', content: 'turn 1' },
          turn1Json.choices[0]!.message,
          { role: 'user', content: 'turn 2' },
        ],
      }),
    });
    expect(turn2.status).toBe(200);
    // Affinity preferred up-ok directly, skipping up-fail!
    expect(calls).toEqual(['up-ok']);
    expect((seenMessages.at(-1) as Array<{ reasoning_opaque?: string }>)[1]?.reasoning_opaque).toBe('raw-up-ok');

    // 3. Pairwise cross-protocol translation: OpenAI Chat Completions -> Gemini GenerateContent.
    const translatedRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-only', messages: [{ role: 'user', content: 'translate me' }] }),
    });
    const translatedBodyText = await translatedRes.text();
    expect(translatedRes.status, translatedBodyText).toBe(200);
    const translatedJson = JSON.parse(translatedBodyText) as { choices: Array<{ message: { content: string } }> };
    expect(translatedJson.choices[0]?.message.content).toBe('from-gemini');
    await flush();
    const gemUsage = (await repo.usage.listAll()).find(row => row.model === 'gemini-only');
    expect(gemUsage).toBeDefined();
    expect(tokenCountsFromUsage(gemUsage!)).toEqual({ input: 6, output: 2 });

    // 4. Non-streaming byte-bound overflow -> ordinary 502 error (no RangeError panic).
    forceOverflow = true;
    const overflowRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'big' }] }),
    });
    expect(overflowRes.status).toBe(502);
    expect((await overflowRes.json() as { error: { message: string } }).error.message).toContain('exceeded 8192 bytes');
    forceOverflow = false;

    // 5. Mid-stream panic after headers committed -> yields SSE error frame cleanly.
    await flush();
    forcePanic = true;
    const panicRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'panic' }] }),
    });
    expect(panicRes.status).toBe(200);
    const panicBody = await panicRes.text();
    expect(panicBody).toContain('"content":"before"');
    expect(panicBody).toContain('live upstream panic');
    expect(panicBody).not.toContain('[DONE]');
    forcePanic = false;

    const panicErrors = await takeBackgroundErrors();
    expect(panicErrors.every(error => error instanceof Error && error.message.includes('live upstream panic'))).toBe(true);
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
        openaiChatCompletions: createChatProviderPipeline(async ({ signal }, emit) => {
          if (mode === 'abort-scalar') {
            await new Promise<void>(resolve => {
              if (signal.aborted) { resolve(); return; }
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return emit.error(500, { error: { type: 'server_error', message: 'after abort' } });
          }
          if (mode === 'malformed-sse') {
            return emit.stream(async function* () {
              yield* decodeOpenAIChatCompletionsStream<HttpStreamError>(byteStream('data: {"choices":"not-an-array","unexpected":true}\n\n'));
            });
          }
          if (mode === 'wire-error-sse') {
            return emit.stream(async function* () {
              yield* decodeOpenAIChatCompletionsStream<HttpStreamError>(
                byteStream('data: {"error":{"type":"rate_limit_error","message":"slow down"}}\n\n'),
              );
            });
          }
          if (mode === 'ok-inband-error') {
            return emit.stream(async function* () {
              yield {
                ok: true,
                value: {
                  id: 'c-inband',
                  object: 'chat.completion.chunk',
                  created: 1,
                  model: 'gpt-4o',
                  choices: [],
                  error: { message: 'in-band boom' },
                } as unknown as OpenAIChatCompletionsStreamEvent,
              };
            });
          }
          return emit.stream(async function* (streamSignal) {
            yield {
              ok: true,
              value: {
                id: 'c-ab',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-4o',
                choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
              },
            };
            await new Promise<void>(resolve => {
              if (streamSignal.aborted) { resolve(); return; }
              streamSignal.addEventListener('abort', () => resolve(), { once: true });
            });
            yield { ok: false, error: { kind: 'protocol', cause: new Error('aborted during collect') } };
          });
        }),
      }),
    };

    const { app, dumpStubs, flush } = await setupChatApp({
      plugins,
      models: [{ upstreamId: 'up-1', modelId: 'gpt-4o' }],
    });

    // 1. Malformed non-error SSE chunk decoded by real decodeOpenAIChatCompletionsStream -> internal_error, NOT verbatim chunk.
    mode = 'malformed-sse';
    const malformedSse = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(malformedSse.status).toBe(200);
    const malformedSseText = await malformedSse.text();
    expect(malformedSseText).toContain('"type":"internal_error"');
    expect(malformedSseText).not.toContain('"unexpected":true');
    expect(malformedSseText).not.toContain('[DONE]');
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeTruthy();

    const malformedCollect = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(malformedCollect.status).toBe(502);
    const malformedCollectJson = await malformedCollect.json() as { error: { type: string }; unexpected?: boolean };
    expect(malformedCollectJson.error.type).toBe('internal_error');
    expect(malformedCollectJson.unexpected).toBeUndefined();
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeTruthy();

    // 2. Genuine wire error SSE chunk decoded by real decoder -> preserved verbatim.
    mode = 'wire-error-sse';
    const wireErrCollect = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(wireErrCollect.status).toBe(502);
    expect(await wireErrCollect.json()).toEqual({ error: { type: 'rate_limit_error', message: 'slow down' } });
    await flush();

    // 3. Ok-delivered in-band error event populates dump.meta.error and omits [DONE].
    mode = 'ok-inband-error';
    const okInBandRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(okInBandRes.status).toBe(200);
    const okInBandText = await okInBandRes.text();
    expect(okInBandText).toContain('in-band boom');
    expect(okInBandText).not.toContain('[DONE]');
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toEqual({ kind: 'failed', reason: 'in-band boom' });

    // 4. Client abort on pre-header scalar error -> 499 and dump.meta.error remains null.
    mode = 'abort-scalar';
    const abortScalarCtrl = new AbortController();
    const scalarPromise = app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
      signal: abortScalarCtrl.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    abortScalarCtrl.abort('client gone');
    const abortScalarRes = await scalarPromise;
    expect(abortScalarRes.status).toBe(499);
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();

    // 5. Client abort during non-streaming collection -> 499 and dump.meta.error remains null.
    mode = 'abort-collect';
    const abortCollectCtrl = new AbortController();
    const collectPromise = app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
      signal: abortCollectCtrl.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    abortCollectCtrl.abort('client gone');
    const abortCollectRes = await collectPromise;
    expect(abortCollectRes.status).toBe(499);
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();
  });

  it('completes cross-protocol translated n > 1 SSE streams cleanly with data: [DONE] rather than rejecting choice count', async () => {
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        anthropicMessages: createAnthropicProviderPipeline(async function* () {
          yield {
            ok: true,
            value: {
              type: 'message_start',
              message: {
                id: 'msg_n2',
                type: 'message',
                role: 'assistant',
                model: 'claude-translated',
                content: [],
                stop_reason: null,
                stop_details: null,
                container: null,
                diagnostics: null,
                stop_sequence: null,
                usage: createAnthropicMessagesUsage(10, 0),
              },
            },
          };
          yield { ok: true, value: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } } };
          yield { ok: true, value: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Single translated choice' } } };
          yield { ok: true, value: { type: 'content_block_stop', index: 0 } };
          yield {
            ok: true,
            value: {
              type: 'message_delta',
              delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null },
              usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(10, 4)),
            },
          };
          yield { ok: true, value: { type: 'message_stop' } };
        }),
      }),
    };

    const { app, dumpStubs, flush } = await setupChatApp({
      plugins,
      models: [{ upstreamId: 'up-anth', modelId: 'claude-translated', endpoints: { anthropicMessages: {} } }],
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-translated',
        n: 2,
        stream: true,
        messages: [{ role: 'user', content: 'Say hello' }],
      }),
    });
    expect(res.status).toBe(200);
    const sseText = await res.text();
    expect(sseText).toContain('Single translated choice');
    expect(sseText).toContain('data: [DONE]');
    expect(sseText).not.toContain('"type":"internal_error"');
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();
  });
});

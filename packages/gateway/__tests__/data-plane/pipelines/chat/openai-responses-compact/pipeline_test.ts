import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../../../src/data-plane/http/serve-pipeline-http.ts';
import type { ModelCandidate } from '../../../../../src/data-plane/models/resolution.ts';
import {
  chatOperationFacts,
  type ChatBodyPipeline,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createOpenAIResponsesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/body.ts';
import { createOpenAIResponsesHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/http.ts';
import { billableUsageFromOpenAIResponsesResult } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/usage.ts';
import { createOpenAIResponsesCompactHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/http.ts';
import {
  type ChatTargetApi,
  type GatewayAuth,
  type GatewaySubRequestEntries,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import {
  localWebSearchFetchPageEntry,
  localWebSearchQueryEntry,
} from '../../../../../src/data-plane/pipelines/search/local-web-search/operation.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../../src/repo/types.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  optional,
  required,
  type Deferred,
  type Result,
} from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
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

const SERVER_SECRET = '56'.repeat(32);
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

const buildApiKey = (userId: number, overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_oai_compact',
  userId,
  name: 'oai-compact',
  key: 'sk-oai-compact',
  serverSecret: SERVER_SECRET,
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
  openaiResponsesRetentionSeconds: 86400,
  ...overrides,
});

const createStubPlugin = (kind: UpstreamKind, pipelines: UpstreamPipelines): UpstreamPlugin => ({
  kind,
  defaultFlags: ALL_FLAGS_OFF,
  pipelines,
  getModels: async () => [],
});

const createCompactProvider = (
  handler: (facts: { readonly payload: CanonicalOpenAIResponsesCompactPayload }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiResponsesCompact'>;
  }>,
): UpstreamPipeline<'openaiResponsesCompact'> =>
  upstreamOperationFacts<'openaiResponsesCompact'>().compose('stub:openai-responses-compact', {
    entry: upstreamEntrySlots<'openaiResponsesCompact'>(),
    exit: upstreamExitSlots<'openaiResponsesCompact'>(),
    stages: [],
    ending: upstreamOperationFacts<'openaiResponsesCompact'>().defineStage({
      name: 'stub:openai-responses-compact:dial',
      request: { needs: upstreamEntrySlots<'openaiResponsesCompact'>() },
      return: { provides: upstreamExitSlots<'openaiResponsesCompact'>() },
      execute: async facts => await handler(facts),
    }),
  });

const createResponsesProvider = (
  handler: (
    facts: { readonly payload: CanonicalOpenAIResponsesPayload },
    emit: {
      readonly stream: (
        gen: () => AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>, void, unknown>,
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
              () => gen(),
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

const unusedSubRequests = (): GatewaySubRequestEntries => ({
  imageGenerations: (() => {
    throw new Error('unused');
  }) as unknown as GatewaySubRequestEntries['imageGenerations'],
  imageEdits: (() => {
    throw new Error('unused');
  }) as unknown as GatewaySubRequestEntries['imageEdits'],
  alphaSearch: (() => {
    throw new Error('unused');
  }) as unknown as GatewaySubRequestEntries['alphaSearch'],
  localWebSearchQuery: localWebSearchQueryEntry,
  localWebSearchFetchPage: localWebSearchFetchPageEntry,
});

describe('chat/openai-responses-compact pipeline', () => {
  it('handles native /responses/compact, strips store & stream, populates created_at, and records usage + chat performance', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const model: UpstreamModel = {
      id: 'gpt-5-native-compact',
      upstreamModelId: 'gpt-5-native-compact',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: { compact: true } },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [] as readonly FlagId[],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-compact', name: 'Compact' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const seen: CanonicalOpenAIResponsesCompactPayload[] = [];
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiResponsesCompact: createCompactProvider(async ({ payload }) => {
          seen.push(payload);
          const result: OpenAIResponsesCompactionResultEx = {
            id: 'resp_cmp_native_1',
            object: 'response.compaction',
            output: [
              {
                type: 'compaction',
                id: 'cmp_1',
                encrypted_content: 'native_opaque_blob',
              },
            ],
            usage: {
              input_tokens: 100,
              output_tokens: 25,
              total_tokens: 125,
            },
          };
          return {
            http: { status: 200, headers: [['x-compact-mode', 'native']], body: null, startedAt: performance.now() },
            outcome: { kind: 'result', value: result },
          };
        }),
      }),
    };

    const responsesBody = createOpenAIResponsesBodyPipeline({
      plugins,
      targets: {
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        anthropicMessages: unusedBody<'anthropicMessages'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: unusedSubRequests(),
    });
    const entry = asEntry(createOpenAIResponsesCompactHttpPipeline({
      plugins,
      generate: responsesBody,
    }));

    const background: Promise<unknown>[] = [];
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/responses/compact', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiResponsesCompact.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => {
        work.catch(() => undefined);
        background.push(work);
      },
    }));

    const res = await app.request('/v1/responses/compact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-native-compact',
        store: true,
        stream: true,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Summarize this' }] }],
      }),
    });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get('x-compact-mode')).toBe('native');
    const json = await res.json() as OpenAIResponsesCompactionResultEx;
    expect(json.object).toBe('response.compaction');
    expect(typeof json.created_at).toBe('number');
    expect(seen).toHaveLength(1);
    expect((seen[0] as unknown as Record<string, unknown>).store).toBeUndefined();
    expect((seen[0] as unknown as Record<string, unknown>).stream).toBeUndefined();

    await Promise.allSettled(background);
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(tokenCountsFromUsage(usageRows[0]!).input).toBe(100);
    expect(tokenCountsFromUsage(usageRows[0]!).output).toBe(25);
    const perfRows = await repo.performance.listAll();
    expect(perfRows.some(row => row.operation === 'chat')).toBe(true);
  });

  it('runs compact-shim with empty-text fallback retry, combines usage, and persists compaction snapshot for previous_response_id expansion', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const model: UpstreamModel = {
      id: 'gpt-5-shim-compact',
      upstreamModelId: 'gpt-5-shim-compact',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: ['openai-responses-compact-shim'] as readonly FlagId[],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-shim', name: 'Shim' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    let callIndex = 0;
    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiResponses: createResponsesProvider(async ({ payload }, emit) => {
          seenPayloads.push(payload);
          const turn = ++callIndex;
          return emit.stream(async function* () {
            // Attempt 1 (cache-sharing): return empty output text to trigger fallback retry.
            // Attempt 2 (system prompt fallback): return compacted summary text.
            // Attempt 3 (follow-up /v1/responses with previous_response_id): return normal text.
            const text = turn === 1 ? '' : turn === 2 ? 'Compacted state: user prefers dark theme.' : 'Understood!';
            const usage = turn === 1
              ? { input_tokens: 40, output_tokens: 5, total_tokens: 45 }
              : turn === 2
                ? { input_tokens: 30, output_tokens: 15, total_tokens: 45 }
                : { input_tokens: 20, output_tokens: 6, total_tokens: 26 };
            const response = {
              id: `resp_gen_${turn}`,
              object: 'response' as const,
              model: 'gpt-5-shim-compact',
              status: 'completed' as const,
              error: null,
              incomplete_details: null,
              output: text.length > 0
                ? [
                    {
                      type: 'message' as const,
                      id: `msg_${turn}`,
                      role: 'assistant' as const,
                      status: 'completed' as const,
                      content: [{ type: 'output_text' as const, text, annotations: [] }],
                    },
                  ]
                : [],
              usage,
            };
            yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } } };
            if (response.output.length > 0) {
              yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 1, output_index: 0, item: response.output[0]! } };
            }
            yield { ok: true, value: { type: 'response.completed', sequence_number: 2, response } };
          });
        }),
      }),
    };

    const responsesBody = createOpenAIResponsesBodyPipeline({
      plugins,
      targets: {
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        anthropicMessages: unusedBody<'anthropicMessages'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: unusedSubRequests(),
    });
    const compactEntry = asEntry(createOpenAIResponsesCompactHttpPipeline({
      plugins,
      generate: responsesBody,
    }));
    const responsesEntry = asEntry(createOpenAIResponsesHttpPipeline({
      body: responsesBody,
    }));

    const background: Promise<unknown>[] = [];
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/responses/compact', c => servePipelineHttp(c, {
      entry: compactEntry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiResponsesCompact.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => {
        work.catch(() => undefined);
        background.push(work);
      },
    }));
    app.post('/v1/responses', c => servePipelineHttp(c, {
      entry: responsesEntry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiResponses.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => {
        work.catch(() => undefined);
        background.push(work);
      },
    }));

    const compactRes = await app.request('/v1/responses/compact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-shim-compact',
        store: true,
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'I prefer dark theme.' }] },
        ],
      }),
    });

    expect(compactRes.status, await compactRes.clone().text()).toBe(200);
    const compacted = await compactRes.json() as OpenAIResponsesCompactionResultEx;
    expect(compacted.object).toBe('response.compaction');
    expect(compacted.usage?.input_tokens).toBe(70);
    expect(compacted.usage?.output_tokens).toBe(20);
    expect(compacted.output.some(item => item.type === 'compaction')).toBe(true);
    expect(seenPayloads).toHaveLength(2);

    // Next /v1/responses turn can continue directly from the persisted compaction snapshot.
    const followUpRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-shim-compact',
        stream: false,
        previous_response_id: compacted.id,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What theme do I prefer?' }] }],
      }),
    });
    expect(followUpRes.status).toBe(200);
    expect(seenPayloads).toHaveLength(3);
    expect(JSON.stringify(seenPayloads[2]?.input)).toContain('Compacted state: user prefers dark theme.');

    // Unknown previous_response_id yields verbatim 400 previous_response_not_found.
    const missingRes = await app.request('/v1/responses/compact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-shim-compact',
        previous_response_id: 'resp_does_not_exist',
        input: [],
      }),
    });
    expect(missingRes.status).toBe(400);
    const missingJson = await missingRes.json() as { error: { code: string } };
    expect(missingJson.error.code).toBe('previous_response_not_found');

    // Malformed JSON yields 400.
    const badRes = await app.request('/v1/responses/compact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid',
    });
    expect(badRes.status).toBe(400);

    await Promise.allSettled(background);
  });

  it('normalizes native compact exclusive cached tokens + cache_creation_input_tokens, clamps inconsistent counts without RangeError, and returns 499 on abort', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const exclusiveModel: UpstreamModel = {
      id: 'gpt-5-compact-exclusive',
      upstreamModelId: 'gpt-5-compact-exclusive',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: ['usage-exclusive-cached-tokens'],
    };
    const clampModel: UpstreamModel = {
      id: 'gpt-5-compact-clamp',
      upstreamModelId: 'gpt-5-compact-clamp',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-compact-usage', name: 'Compact Usage' }),
      modelsWrite: {
        models: [
          { model: exclusiveModel, source: 'auto' },
          { model: clampModel, source: 'auto' },
        ],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const abortController = new AbortController();
    let triggerAbort = false;

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiResponsesCompact: createCompactProvider(async facts => {
          if (triggerAbort) {
            abortController.abort(new Error('client cancelled'));
            return {
              http: { status: 502, headers: [], body: null, startedAt: performance.now() },
              outcome: {
                kind: 'error',
                error: { source: 'upstream', status: 502, body: { error: { type: 'server_error', message: 'aborted' } } },
              },
            };
          }
          if (facts.payload.model === 'gpt-5-compact-exclusive') {
            // Exclusive cached tokens where input_tokens < cached_tokens plus cache_creation_input_tokens alias.
            return {
              http: { status: 200, headers: [], body: null, startedAt: performance.now() },
              outcome: {
                kind: 'result',
                value: {
                  id: 'cmp_excl_1',
                  object: 'response.compaction',
                  output: [{ type: 'compaction', id: 'comp_excl_1', encrypted_content: 'enc-excl' }],
                  usage: {
                    input_tokens: 10,
                    input_tokens_details: {
                      cached_tokens: 40,
                      cache_creation_input_tokens: 15,
                    } as unknown as { cached_tokens: number },
                    output_tokens: 5,
                    total_tokens: 70,
                  },
                },
              },
            };
          }
          // Inconsistent third-party usage (cached_tokens > input_tokens without exclusive flag).
          return {
            http: { status: 200, headers: [], body: null, startedAt: performance.now() },
            outcome: {
              kind: 'result',
              value: {
                id: 'cmp_clamp_1',
                object: 'response.compaction',
                output: [{ type: 'compaction', id: 'comp_clamp_1', encrypted_content: 'enc-clamp' }],
                usage: {
                  input_tokens: 10,
                  input_tokens_details: { cached_tokens: 30 },
                  output_tokens: 5,
                  total_tokens: 15,
                },
              },
            },
          };
        }),
      }),
    };

    const entry = asEntry(createOpenAIResponsesCompactHttpPipeline({
      plugins,
      generate: unusedBody<'openaiResponses'>(),
    }));

    const background: Promise<unknown>[] = [];
    const drainBackground = async (): Promise<void> => {
      let cursor = 0;
      while (cursor < background.length) {
        const batch = background.slice(cursor);
        cursor = background.length;
        await Promise.allSettled(batch);
      }
    };

    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/responses/compact', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiResponsesCompact.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => {
        work.catch(() => undefined);
        background.push(work);
      },
    }));

    // 1. Exclusive cached tokens + cache_creation_input_tokens normalized & metered without RangeError.
    const exclRes = await app.request('/v1/responses/compact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-compact-exclusive', input: [] }),
    });
    expect(exclRes.status, await exclRes.clone().text()).toBe(200);
    const exclBody = await exclRes.json() as OpenAIResponsesCompactionResultEx;
    expect(exclBody.usage?.input_tokens).toBe(65);
    expect(exclBody.usage?.input_tokens_details?.cached_tokens).toBe(40);
    expect(exclBody.usage?.input_tokens_details?.cache_write_tokens).toBe(15);

    // 2. Inconsistent cached_tokens > input_tokens clamps non-cached input to 0 without throwing RangeError.
    const clampRes = await app.request('/v1/responses/compact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-compact-clamp', input: [] }),
    });
    expect(clampRes.status, await clampRes.clone().text()).toBe(200);

    await drainBackground();
    const usageRows = await repo.usage.listAll();
    const exclUsage = usageRows.find(row => row.model === 'gpt-5-compact-exclusive');
    expect(exclUsage).toBeDefined();
    expect(tokenCountsFromUsage(exclUsage!)).toMatchObject({
      input: 10,
      input_cache_read: 40,
      input_cache_write: 15,
      output: 5,
    });
    const clampUsage = usageRows.find(row => row.model === 'gpt-5-compact-clamp');
    expect(clampUsage).toBeDefined();
    expect(tokenCountsFromUsage(clampUsage!)).toMatchObject({
      input: 10,
      input_cache_read: 30,
      output: 5,
    });
    // Direct defense-in-depth clamping when cached_tokens exceeds input_tokens without prior folding.
    const warnings: string[] = [];
    const clamped = billableUsageFromOpenAIResponsesResult(
      {
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 30 },
          output_tokens: 5,
          total_tokens: 15,
        },
      },
      message => warnings.push(message),
    );
    expect(clamped).toMatchObject({ input: 0, cacheRead: 30, cacheWrite: 0, output: 5 });
    expect(warnings).toHaveLength(1);

    // 3. Abort-first returns 499 with empty body on scalar error.
    triggerAbort = true;
    const abortRes = await app.request(new Request('http://localhost/v1/responses/compact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-compact-clamp', input: [] }),
      signal: abortController.signal,
    }));
    expect(abortRes.status).toBe(499);
    expect(await abortRes.text()).toBe('');

    await drainBackground();
  });
});

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../../../src/data-plane/http/serve-pipeline-http.ts';
import { createAnthropicMessagesCountTokensBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages-count-tokens/body.ts';
import { createAnthropicMessagesCountTokensHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages-count-tokens/http.ts';
import { createGeminiGenerateContentCountTokensBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content-count-tokens/body.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../../src/repo/types.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry } from '@floway-dev/pipeline';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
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
  type UpstreamPipeline,
  type UpstreamPipelines,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = '12'.repeat(32);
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
  id: 'key_anth_ct',
  userId,
  name: 'anth-ct',
  key: 'sk-anth-ct',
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

const createAnthropicCountTokensProvider = (
  handler: (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly payload: AnthropicMessagesRequestPayload;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'anthropicMessagesCountTokens'>;
  }>,
): UpstreamPipeline<'anthropicMessagesCountTokens'> =>
  upstreamOperationFacts<'anthropicMessagesCountTokens'>().compose('stub:anthropic-count-tokens', {
    entry: upstreamEntrySlots<'anthropicMessagesCountTokens'>(),
    exit: upstreamExitSlots<'anthropicMessagesCountTokens'>(),
    stages: [],
    ending: upstreamOperationFacts<'anthropicMessagesCountTokens'>().defineStage({
      name: 'stub:anthropic-count-tokens:dial',
      request: { needs: upstreamEntrySlots<'anthropicMessagesCountTokens'>() },
      return: { provides: upstreamExitSlots<'anthropicMessagesCountTokens'>() },
      execute: async facts => await handler(facts),
    }),
  });

const createGeminiCountTokensProvider = (
  handler: (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly payload: GeminiGenerateContentPayload;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'geminiGenerateContentCountTokens'>;
  }>,
): UpstreamPipeline<'geminiGenerateContentCountTokens'> =>
  upstreamOperationFacts<'geminiGenerateContentCountTokens'>().compose('stub:gemini-count-tokens', {
    entry: upstreamEntrySlots<'geminiGenerateContentCountTokens'>(),
    exit: upstreamExitSlots<'geminiGenerateContentCountTokens'>(),
    stages: [],
    ending: upstreamOperationFacts<'geminiGenerateContentCountTokens'>().defineStage({
      name: 'stub:gemini-count-tokens:dial',
      request: { needs: upstreamEntrySlots<'geminiGenerateContentCountTokens'>() },
      return: { provides: upstreamExitSlots<'geminiGenerateContentCountTokens'>() },
      execute: async facts => await handler(facts),
    }),
  });

describe('chat/anthropic-messages-count-tokens pipeline', () => {
  it('handles native count_tokens with raw JSON float preservation, beta extraction/strip, and request shaping with zero usage and zero performance rows', async () => {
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
      enabledFlags: ['rewrite-all-system-to-user', 'strip-billing-attribution'] as readonly FlagId[],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-anth', name: 'Anthropic' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const seen: Array<{ readonly headers: HttpHeaders; readonly payload: AnthropicMessagesRequestPayload }> = [];
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        anthropicMessagesCountTokens: createAnthropicCountTokensProvider(async facts => {
          seen.push({ headers: facts['http.headers'], payload: facts.payload });
          return {
            http: { status: 200, headers: [['x-count-src', 'anthropic-native']], body: null, startedAt: performance.now() },
            outcome: { kind: 'result', value: { input_tokens: 123 } },
          };
        }),
      }),
    };

    const bodyHolder: {
      anthropic?: ReturnType<typeof createAnthropicMessagesCountTokensBodyPipeline>;
      gemini?: ReturnType<typeof createGeminiGenerateContentCountTokensBodyPipeline>;
    } = {};
    bodyHolder.gemini = createGeminiGenerateContentCountTokensBodyPipeline({
      plugins,
      countTokensTargets: {
        anthropicMessagesCountTokens: () => bodyHolder.anthropic!,
      },
    });
    bodyHolder.anthropic = createAnthropicMessagesCountTokensBodyPipeline({
      plugins,
      countTokensTargets: {
        geminiGenerateContentCountTokens: () => bodyHolder.gemini!,
      },
    });
    const entry = asEntry(createAnthropicMessagesCountTokensHttpPipeline({ body: bodyHolder.anthropic }));

    const background: Promise<unknown>[] = [];
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/messages/count_tokens', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.anthropicMessagesCountTokens.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => {
        work.catch(() => undefined);
        background.push(work);
      },
    }));

    const res = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-beta': 'prompt-caching-2024-07-31, interleaved-thinking-2025-05-14',
      },
      body: '{"model":"claude-sonnet-4-5","temperature":1.0,"system":[{"type":"text","text":"x-anthropic-billing-header: abc"},{"type":"text","text":"Be helpful."}],"messages":[{"role":"user","content":"Hello"}]}',
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-count-src')).toBe('anthropic-native');
    expect(await res.json()).toEqual({ input_tokens: 123 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.payload.anthropicBeta).toEqual([
      'prompt-caching-2024-07-31',
      'interleaved-thinking-2025-05-14',
    ]);
    expect(getHeader(seen[0]!.headers, 'anthropic-beta')).toBeUndefined();
    expect(seen[0]?.payload.body.system).toBe('');
    expect(JSON.stringify(seen[0]?.payload.body)).toContain('"temperature":1.0');
    expect(JSON.stringify(seen[0]?.payload.body.messages)).not.toContain('x-anthropic-billing-header');
    expect(JSON.stringify(seen[0]?.payload.body.messages)).toContain('Be helpful.');

    // Rejects missing `messages` array with 400 without dialing upstream.
    const missingMessagesRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5' }),
    });
    expect(missingMessagesRes.status).toBe(400);
    expect(seen).toHaveLength(1);

    // Rejects `anthropic_beta` or `betas` inside JSON body without dialing upstream.
    const badBodyRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        betas: ['prompt-caching-2024-07-31'],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(badBodyRes.status).toBe(400);
    expect(seen).toHaveLength(1);

    await Promise.allSettled(background);
    expect(await repo.usage.listAll()).toHaveLength(0);
    expect(await repo.performance.listAll()).toHaveLength(0);
  });

  it('translates count_tokens through real geminiGenerateContentCountTokens body, reshapes totalTokens -> input_tokens, translates errors, and records zero telemetry', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const model: UpstreamModel = {
      id: 'gemini-2.5-pro',
      upstreamModelId: 'gemini-2.5-pro',
      limits: {},
      kind: 'chat',
      endpoints: { geminiGenerateContent: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-gem', name: 'Gemini' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    let mode: 'ok' | 'upstream-429' = 'ok';
    const seenGemini: Array<{ readonly headers: HttpHeaders; readonly payload: GeminiGenerateContentPayload }> = [];
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        geminiGenerateContentCountTokens: createGeminiCountTokensProvider(async facts => {
          seenGemini.push({ headers: facts['http.headers'], payload: facts.payload });
          if (mode === 'upstream-429') {
            return {
              http: { status: 429, headers: [], body: null, startedAt: performance.now() },
              outcome: {
                kind: 'error',
                error: {
                  source: 'upstream',
                  status: 429,
                  body: {
                    error: {
                      code: 429,
                      message: 'Rate limit exceeded',
                      status: 'RESOURCE_EXHAUSTED',
                    },
                  },
                },
              },
            };
          }
          return {
            http: { status: 200, headers: [], body: null, startedAt: performance.now() },
            outcome: { kind: 'result', value: { totalTokens: 88 } },
          };
        }),
      }),
    };

    const bodyHolder: {
      anthropic?: ReturnType<typeof createAnthropicMessagesCountTokensBodyPipeline>;
      gemini?: ReturnType<typeof createGeminiGenerateContentCountTokensBodyPipeline>;
    } = {};
    bodyHolder.gemini = createGeminiGenerateContentCountTokensBodyPipeline({
      plugins,
      countTokensTargets: {
        anthropicMessagesCountTokens: () => bodyHolder.anthropic!,
      },
    });
    bodyHolder.anthropic = createAnthropicMessagesCountTokensBodyPipeline({
      plugins,
      countTokensTargets: {
        geminiGenerateContentCountTokens: () => bodyHolder.gemini!,
      },
    });
    const entry = asEntry(createAnthropicMessagesCountTokensHttpPipeline({ body: bodyHolder.anthropic }));

    const background: Promise<unknown>[] = [];
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/messages/count_tokens', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.anthropicMessagesCountTokens.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => {
        work.catch(() => undefined);
        background.push(work);
      },
    }));

    const okRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-beta': 'interleaved-thinking-2025-05-14',
      },
      body: JSON.stringify({
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'Count these tokens' }],
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ input_tokens: 88 });
    expect(seenGemini).toHaveLength(1);
    expect(getHeader(seenGemini[0]!.headers, 'anthropic-beta')).toBeUndefined();
    expect((seenGemini[0]!.payload as unknown as Record<string, unknown>).model).toBeUndefined();

    mode = 'upstream-429';
    const errRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'Trigger 429' }],
      }),
    });
    expect(errRes.status).toBe(429);
    const errBody = await errRes.json() as { type: string; error: { type: string; message: string } };
    expect(errBody.type).toBe('error');
    expect(errBody.error.type).toBe('rate_limit_error');
    expect(errBody.error.message).toContain('Rate limit exceeded');

    const badJsonRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    expect(badJsonRes.status).toBe(400);

    const missingModelRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'unknown-model', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(missingModelRes.status).toBe(404);

    await Promise.allSettled(background);
    expect(await repo.usage.listAll()).toHaveLength(0);
    expect(await repo.performance.listAll()).toHaveLength(0);
  });

  it('short-circuits with 499 empty body when aborted before scalar error rendering', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const model: UpstreamModel = {
      id: 'claude-abort',
      upstreamModelId: 'claude-abort',
      limits: {},
      kind: 'chat',
      endpoints: { anthropicMessages: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-abort', name: 'Anthropic Abort' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const controller = new AbortController();
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        anthropicMessagesCountTokens: createAnthropicCountTokensProvider(async () => {
          controller.abort(new Error('client disconnected'));
          return {
            http: { status: 502, headers: [], body: null, startedAt: performance.now() },
            outcome: {
              kind: 'error',
              error: { source: 'upstream', status: 502, body: { error: { type: 'api_error', message: 'upstream failed' } } },
            },
          };
        }),
      }),
    };

    const bodyHolder: {
      anthropic?: ReturnType<typeof createAnthropicMessagesCountTokensBodyPipeline>;
      gemini?: ReturnType<typeof createGeminiGenerateContentCountTokensBodyPipeline>;
    } = {};
    bodyHolder.gemini = createGeminiGenerateContentCountTokensBodyPipeline({
      plugins,
      countTokensTargets: { anthropicMessagesCountTokens: () => bodyHolder.anthropic! },
    });
    bodyHolder.anthropic = createAnthropicMessagesCountTokensBodyPipeline({
      plugins,
      countTokensTargets: { geminiGenerateContentCountTokens: () => bodyHolder.gemini! },
    });
    const entry = asEntry(createAnthropicMessagesCountTokensHttpPipeline({ body: bodyHolder.anthropic }));

    const background: Promise<unknown>[] = [];
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/messages/count_tokens', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.anthropicMessagesCountTokens.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => {
        work.catch(() => undefined);
        background.push(work);
      },
    }));

    const res = await app.request(new Request('http://localhost/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-abort', messages: [{ role: 'user', content: 'abort' }] }),
      signal: controller.signal,
    }));
    expect(res.status).toBe(499);
    expect(await res.text()).toBe('');

    await Promise.allSettled(background);
  });
});

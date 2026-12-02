import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../../../src/data-plane/http/serve-pipeline-http.ts';
import type { ModelCandidate } from '../../../../../src/data-plane/models/resolution.ts';
import {
  chatOperationFacts,
  type ChatCountTokensBodyPipeline,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createGeminiGenerateContentCountTokensBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content-count-tokens/body.ts';
import { createGeminiGenerateContentCountTokensHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content-count-tokens/http.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../../src/repo/types.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import { createStrictWaitUntil } from '../../strict-wait-until.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import {
  asEntry,
  optional,
  required,
} from '@floway-dev/pipeline';
import type { ModelEndpoints } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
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

const SERVER_SECRET = 'ef'.repeat(32);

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
  id: 'key_gem_ct',
  userId,
  name: 'gem-ct',
  key: 'sk-gem-ct',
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

const createNativeCountTokensProvider = (
  handler: (facts: {
    readonly upstream: { readonly id: string };
    readonly payload: GeminiGenerateContentPayload;
    readonly signal: AbortSignal;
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
      execute: async (facts, scope) => await handler({ ...facts, signal: scope.signal }),
    }),
  });

const createStubAnthropicCountTokensBody = (
  handler: (payload: UpstreamPayload<'anthropicMessagesCountTokens'>) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'anthropicMessagesCountTokens'>;
  }>,
): ChatCountTokensBodyPipeline<'anthropicMessagesCountTokens'> => {
  const space = chatOperationFacts<'anthropicMessagesCountTokens'>();
  return space.compose('stub:anthropic-count-tokens:body', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'anthropicMessagesCountTokens'>>(),
      targetApi: optional<ChatTargetApi>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
    },
    stages: [],
    ending: space.defineStage({
      name: 'stub:anthropic-count-tokens:exec',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          auth: required<GatewayAuth>(),
          requestedModel: required<string>(),
          candidate: required<ModelCandidate>(),
          payload: required<UpstreamPayload<'anthropicMessagesCountTokens'>>(),
          targetApi: optional<ChatTargetApi>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
      },
      execute: async facts => {
        const res = await handler(facts.payload);
        return {
          ...res,
          selectedCandidate: {
            upstream: facts.candidate.upstream,
            model: facts.candidate.model,
            targetApi: 'anthropicMessages',
          },
        };
      },
    }),
  });
};

describe('chat/gemini-generate-content-count-tokens pipeline', () => {
  it('handles native :countTokens (contents & generateContentRequest with raw JSON numbers) with zero billing and zero performance rows', async () => {
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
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
      enabledFlags: ['rewrite-all-system-to-user'] as readonly FlagId[],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-gem', name: 'Gem' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const seenPayloads: GeminiGenerateContentPayload[] = [];
    let abortOnDial = false;
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        geminiGenerateContentCountTokens: createNativeCountTokensProvider(async ({ payload, signal }) => {
          seenPayloads.push(payload);
          if (abortOnDial) {
            await new Promise<void>(resolve => {
              if (signal.aborted) { resolve(); return; }
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return {
              http: { status: 500, headers: [], body: null, startedAt: performance.now() },
              outcome: { kind: 'error', error: { source: 'upstream', status: 500, body: 'after abort' } },
            };
          }
          return {
            http: { status: 200, headers: [['x-count-src', 'native']], body: null, startedAt: performance.now() },
            outcome: { kind: 'result', value: { totalTokens: 23 } },
          };
        }),
      }),
    };

    const unusedAnthropicCountTokens = createStubAnthropicCountTokensBody(async () => {
      throw new Error('should not translate native Gemini');
    });
    const body = createGeminiGenerateContentCountTokensBodyPipeline({
      plugins,
      countTokensTargets: {
        anthropicMessagesCountTokens: () => unusedAnthropicCountTokens,
      },
    });
    const entry = asEntry(createGeminiGenerateContentCountTokensHttpPipeline({ body }));

    const bg = createStrictWaitUntil();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1beta/models/:modelAction{.+}', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.geminiGenerateContentCountTokens.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));

    // 1. Direct contents payload with float 1.0 parses cleanly as standard JSON number.
    const res1 = await app.request('/v1beta/models/models/gemini-2.5-pro:countTokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"contents":[{"role":"user","parts":[{"text":"hi","videoMetadata":{"fps":1.0}}]}]}',
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('x-count-src')).toBe('native');
    expect(await res1.json()).toEqual({ totalTokens: 23 });

    // 2. Nested generateContentRequest envelope + #799 role rewrite applied.
    const res2 = await app.request('/v1beta/models/gemini-2.5-pro:countTokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        generateContentRequest: {
          model: 'models/gemini-2.5-pro',
          systemInstruction: { parts: [{ text: 'sys' }] },
          contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        },
      }),
    });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ totalTokens: 23 });
    expect(seenPayloads[1]?.systemInstruction).toEqual({ parts: [{ text: '' }] });
    expect(seenPayloads[1]?.contents.map(c => c.role)).toEqual(['user', 'user']);

    // 3. Empty and explicit-null payloads normalize missing/nullish contents to [].
    for (const nullishBody of [
      { generateContentRequest: {} },
      { contents: null },
      { generateContentRequest: null },
      { generateContentRequest: { contents: null } },
    ]) {
      const resNullish = await app.request('/v1beta/models/gemini-2.5-pro:countTokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(nullishBody),
      });
      expect(resNullish.status).toBe(200);
      expect(seenPayloads.at(-1)?.contents).toEqual([]);
    }

    // 4. Non-array contents / non-object generateContentRequest -> 400 INVALID_ARGUMENT.
    for (const invalidBody of [
      { contents: 'bad' },
      { generateContentRequest: 'bad' },
      { generateContentRequest: { contents: 42 } },
    ]) {
      const badRes = await app.request('/v1beta/models/gemini-2.5-pro:countTokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(invalidBody),
      });
      expect(badRes.status).toBe(400);
      expect((await badRes.json() as { error: { status: string } }).error.status).toBe('INVALID_ARGUMENT');
    }

    // 5. Client abort on pre-header scalar error -> 499 and dump.meta.error stays null.
    abortOnDial = true;
    const abortCtrl = new AbortController();
    const abortPromise = app.request('/v1beta/models/gemini-2.5-pro:countTokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [] }),
      signal: abortCtrl.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    abortCtrl.abort('gone');
    expect((await abortPromise).status).toBe(499);

    await bg.drainAndExpectNoErrors();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();
    // Zero billing entries and zero performance rows for token counting.
    expect(await repo.usage.listAll()).toHaveLength(0);
    expect(await repo.performance.listAll()).toHaveLength(0);
  });

  it('translates :countTokens through anthropicMessagesCountTokens, reshapes counts & errors, enforces INTERNAL -> 500, and rejects malformed JSON', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const endpoints: ModelEndpoints = { anthropicMessages: {} };
    const model: UpstreamModel = {
      id: 'claude-3-7',
      upstreamModelId: 'claude-3-7',
      limits: { max_output_tokens: 1024 },
      kind: 'chat',
      endpoints,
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

    let mode: 'input_tokens' | 'total_tokens' | 'upstream-418' = 'input_tokens';
    const seenAnthropicPayloads: UpstreamPayload<'anthropicMessagesCountTokens'>[] = [];
    const anthropicCountTokensBody = createStubAnthropicCountTokensBody(async payload => {
      seenAnthropicPayloads.push(payload);
      if (mode === 'upstream-418') {
        return {
          http: { status: 418, headers: [], body: null, startedAt: performance.now() },
          outcome: { kind: 'error', error: { source: 'upstream', status: 418, body: 'weird upstream error' } },
        };
      }
      if (mode === 'total_tokens') {
        return {
          http: { status: 200, headers: [], body: null, startedAt: performance.now() },
          outcome: { kind: 'result', value: { total_tokens: 7 } as unknown as { input_tokens: number } },
        };
      }
      return {
        http: { status: 200, headers: [], body: null, startedAt: performance.now() },
        outcome: { kind: 'result', value: { input_tokens: 42 } },
      };
    });

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {};
    const body = createGeminiGenerateContentCountTokensBodyPipeline({
      plugins,
      countTokensTargets: {
        anthropicMessagesCountTokens: () => anthropicCountTokensBody,
      },
    });
    const entry = asEntry(createGeminiGenerateContentCountTokensHttpPipeline({ body }));

    const bg = createStrictWaitUntil();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1beta/models/:modelAction{.+}', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.geminiGenerateContentCountTokens.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));

    // 1. Translated `{ input_tokens: 42 }` -> `{ totalTokens: 42 }`, stripping `stream` & unsupported Gemini fields.
    mode = 'input_tokens';
    const res1 = await app.request('/v1beta/models/claude-3-7:countTokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'count me' }, { fileData: { fileUri: 'gs://x/y' } }] }],
        safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }],
        tools: [{ googleSearch: {} }],
      }),
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ totalTokens: 42 });
    expect((seenAnthropicPayloads[0]?.body as unknown as Record<string, unknown>).stream).toBeUndefined();

    // 2. Copilot-style `{ total_tokens: 7 }` -> `{ totalTokens: 7 }`.
    mode = 'total_tokens';
    const res2 = await app.request('/v1beta/models/claude-3-7:countTokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ generateContentRequest: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }),
    });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ totalTokens: 7 });

    // 3. Translation input-error (audio inlineData unsupported by Anthropic) -> 400 INVALID_ARGUMENT without dialing.
    const callsBefore = seenAnthropicPayloads.length;
    const resInputErr = await app.request('/v1beta/models/claude-3-7:countTokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: 'AQID' } }] }],
      }),
    });
    expect(resInputErr.status).toBe(400);
    expect((await resInputErr.json() as { error: { status: string } }).error.status).toBe('INVALID_ARGUMENT');
    expect(seenAnthropicPayloads).toHaveLength(callsBefore);

    // 4. Upstream non-standard status -> Gemini INTERNAL mapped to HTTP 500.
    mode = 'upstream-418';
    const res500 = await app.request('/v1beta/models/claude-3-7:countTokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'err' }] }] }),
    });
    expect(res500.status).toBe(500);
    expect(await res500.json()).toMatchObject({ error: { code: 500, status: 'INTERNAL' } });

    // 5. Malformed JSON -> 400 INVALID_ARGUMENT; unknown model -> 404 NOT_FOUND.
    const resBadJson = await app.request('/v1beta/models/claude-3-7:countTokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });
    expect(resBadJson.status).toBe(400);

    const resMissing = await app.request('/v1beta/models/no-such-model:countTokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"contents":[]}',
    });
    expect(resMissing.status).toBe(404);

    await bg.drainAndExpectNoErrors();
    expect(await repo.usage.listAll()).toHaveLength(0);
    expect(await repo.performance.listAll()).toHaveLength(0);
  });
});

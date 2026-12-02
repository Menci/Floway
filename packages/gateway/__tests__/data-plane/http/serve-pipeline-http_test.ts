import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import {
  DATA_PLANE_HTTP_ROUTES,
  matchDataPlaneHttpRoute,
  mountDataPlaneHttpRoutes,
  parseGeminiModelActionPathname,
} from '../../../src/data-plane/http/routes-table.ts';
import {
  servePipelineHttp,
  type HttpPipelineEntry,
} from '../../../src/data-plane/http/serve-pipeline-http.ts';
import {
  gatewayBaseFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../src/data-plane/pipelines/common/facts.ts';
import { panicResponse } from '../../../src/data-plane/pipelines/common/lib/errors.ts';
import { initDumpBroker, initDumpStore } from '../../../src/dump/registry.ts';
import type { AuthVars } from '../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../src/repo/types.ts';
import { installDumpStubs } from '../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import { saveUpstreamForTest } from '../../repo/upstreams.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import { toUpstreamSnapshot, type UpstreamKind, type UpstreamPlugin, type UpstreamRecord } from '@floway-dev/upstream';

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

const SERVER_SECRET = 'ef'.repeat(32);
const utf8 = (text: string) => new TextEncoder().encode(text);

const makeAuthedApp = (
  repo: InMemoryRepo,
  apiKey: ApiKey,
  user: User,
  handler: Parameters<typeof mountDataPlaneHttpRoutes>[1],
) => {
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    await next();
  });
  mountDataPlaneHttpRoutes(app, handler);
  return { app, repo };
};

describe('DATA_PLANE_HTTP_ROUTES & mountDataPlaneHttpRoutes', () => {
  it('declares all 19 data-plane HTTP routes, matches exact and Gemini action paths, and 404s unknown paths before handler runs', async () => {
    expect(DATA_PLANE_HTTP_ROUTES).toHaveLength(19);
    expect(matchDataPlaneHttpRoute('POST', '/v1/chat/completions')?.id).toBe('openaiChatCompletions');
    expect(matchDataPlaneHttpRoute('POST', '/azure-api.codex/responses')?.id).toBe('openaiResponses');
    expect(matchDataPlaneHttpRoute('POST', '/v1/rerank')?.id).toBe('cohereV1Rerank');
    expect(matchDataPlaneHttpRoute('POST', '/v2/rerank')?.id).toBe('cohereV2Rerank');
    expect(matchDataPlaneHttpRoute('POST', '/jina/v1/rerank')?.id).toBe('jinaV1Rerank');
    expect(matchDataPlaneHttpRoute('POST', '/voyage/v1/rerank')?.id).toBe('voyageV1Rerank');
    expect(matchDataPlaneHttpRoute('POST', '/v1/systemone')?.id).toBe('typesafeSystemOne');
    expect(matchDataPlaneHttpRoute('POST', '/v1/decisions')?.id).toBe('openAiDecisions');
    expect(matchDataPlaneHttpRoute('POST', '/v1/alpha/search')?.id).toBe('alphaSearch');
    expect(matchDataPlaneHttpRoute('POST', '/v1beta/models/gemini-2.5-pro:streamGenerateContent')?.id).toBe('geminiGenerateContent');
    expect(matchDataPlaneHttpRoute('POST', '/v1beta/models/gemini-2.5-pro:countTokens')?.id).toBe('geminiGenerateContentCountTokens');
    expect(matchDataPlaneHttpRoute('GET', '/v1/chat/completions')).toBeNull();
    expect(matchDataPlaneHttpRoute('POST', '/unknown')).toBeNull();

    expect(parseGeminiModelActionPathname('/v1beta/models/models/gemini-2.5-pro:countTokens')).toEqual({
      kind: 'ok',
      model: 'gemini-2.5-pro',
      action: 'countTokens',
    });

    const repo = new InMemoryRepo();
    const user = (await repo.users.getById(1))!;
    const apiKey: ApiKey = {
      id: 'key_route',
      userId: user.id,
      name: 'route',
      key: 'sk-route',
      serverSecret: SERVER_SECRET,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      randomizeUpstreams: false,
      deletedAt: null,
      dumpRetentionSeconds: null,
      openaiResponsesRetentionSeconds: 0,
    };

    const hits: string[] = [];
    const { app } = makeAuthedApp(repo, apiKey, user, async (_c, route) => {
      hits.push(route.id);
      return Response.json({ matched: route.id });
    });

    expect((await app.request('/v1/does-not-exist', { method: 'POST' })).status).toBe(404);
    expect(hits).toEqual([]);

    const r1 = await app.request('/v1beta/models/gemini-2.5-pro:countTokens', { method: 'POST' });
    expect(await r1.json()).toEqual({ matched: 'geminiGenerateContentCountTokens' });

    const r2 = await app.request('/v1/models/gemini-2.5-pro:generateContent', { method: 'POST' });
    expect(await r2.json()).toEqual({ matched: 'geminiGenerateContent' });
  });
});

describe('servePipelineHttp', () => {
  const emptyPlugins = {} as Readonly<Record<UpstreamKind, UpstreamPlugin>>;

  it('delivers scalar, null-body (204), streaming, client-cancel, and pre-header panic responses with dump capture and zero leaks', async () => {
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user = (await repo.users.getById(1))!;
    const up = buildCustomUpstreamRecord({ id: 'up-http', name: 'HTTP Upstream' });
    await saveUpstreamForTest(repo.upstreams, up);
    const apiKey: ApiKey = {
      id: 'key_http',
      userId: user.id,
      name: 'http',
      key: 'sk-http',
      serverSecret: SERVER_SECRET,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      randomizeUpstreams: false,
      deletedAt: null,
      dumpRetentionSeconds: 3600,
      openaiResponsesRetentionSeconds: 0,
    };
    await repo.apiKeys.save(apiKey);

    type Mode = 'scalar' | 'status-204' | 'stream' | 'stream-cancel' | 'panic';
    let mode: Mode = 'scalar';
    let upstreamAborted = false;
    let capturedScopeSignal: AbortSignal | undefined;
    const panicEventOrder: string[] = [];

    const entry: HttpPipelineEntry = asEntry(gatewayBaseFacts.compose('http-test-entry', {
      entry: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: gatewayBaseFacts.defineStage({
        name: 'http-stub',
        request: {
          needs: {
            'http.url': required<string>(),
            'http.method': required<string>(),
            'http.headers': required<HttpHeaders>(),
            'http.body': required<Uint8Array | null>(),
            'serve.startedAt': required<number>(),
            auth: required<GatewayAuth>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
        execute: async (_facts, scope) => {
          capturedScopeSignal = scope.signal;
          scope.signal.addEventListener('abort', () => {
            upstreamAborted = true;
            panicEventOrder.push('upstream-aborted');
          }, { once: true });
          const selectedCandidate: SelectedCandidate = {
            upstream: toUpstreamSnapshot(up),
            model: {
              id: 'gpt-4o',
              upstreamModelId: 'gpt-4o',
              limits: {},
              kind: 'chat',
              endpoints: { openaiChatCompletions: {} },
              opaqueBlobCompatibilityScope: { bindToUpstream: true },
              enabledFlags: [],
            },
            targetApi: 'openaiChatCompletions',
          };

          if (mode === 'panic') {
            throw new Error('pre-header invariant boom');
          }
          if (mode === 'status-204') {
            // Even if an upstream/stage attached bytes on 204, allowsBody(204) strips them.
            return {
              http: { status: 204, headers: [], body: utf8('must-be-dropped'), startedAt: performance.now() },
              selectedCandidate,
            };
          }
          if (mode === 'scalar') {
            scope.services.dump?.requestedModel('gpt-4o');
            return {
              http: { status: 200, headers: [['content-type', 'application/json']], body: utf8('{"ok":true}'), startedAt: performance.now() },
              selectedCandidate,
              usage: scope.createDeferred(async () => [{
                modelIdentity: { model: 'gpt-4o', upstream: 'up-http', modelKey: 'gpt-4o', pricing: null },
                billableUsage: { input: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 5 },
              }]),
            };
          }

          const stream = scope.createStream<Uint8Array, HttpStreamError>(async function* (producer) {
            yield { ok: true, value: utf8('data: chunk1\n\n') };
            if (mode === 'stream-cancel') {
              await new Promise<void>(resolve => {
                if (producer.signal.aborted) { resolve(); return; }
                producer.signal.addEventListener('abort', () => resolve(), { once: true });
              });
              return;
            }
            yield { ok: true, value: utf8('data: [DONE]\n\n') };
          });
          return {
            http: { status: 200, headers: [['content-type', 'text/event-stream']], body: stream, startedAt: performance.now() },
            selectedCandidate,
            usage: scope.createDeferred(async () => [{
              modelIdentity: { model: 'gpt-4o', upstream: 'up-http', modelKey: 'gpt-4o', pricing: null },
              billableUsage: { input: 20, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 8 },
            }]),
          };
        },
      }),
    }));

    const background: Promise<unknown>[] = [];
    let signalAbortedInsidePanicResponse = false;
    const { app } = makeAuthedApp(repo, apiKey, user, (c, route) => servePipelineHttp(c, {
      entry,
      panicResponse: error => {
        signalAbortedInsidePanicResponse = capturedScopeSignal?.aborted === true;
        panicEventOrder.push('panic-response');
        return route.panicResponse(error);
      },
      plugins: emptyPlugins,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => { background.push(work); },
    }));

    // 1. Scalar 200 + dump metadata.
    mode = 'scalar';
    const resScalar = await app.request('/v1/chat/completions', { method: 'POST', body: '{"model":"gpt-4o"}' });
    expect(resScalar.status).toBe(200);
    expect(await resScalar.json()).toEqual({ ok: true });
    await Promise.all(background.splice(0));
    expect(stubs.stored.at(-1)?.record.meta).toMatchObject({
      status: 200,
      model: 'gpt-4o',
      targetApi: 'openaiChatCompletions',
      inputTokens: 10,
      outputTokens: 5,
    });

    // 2. 204 strips body cleanly.
    mode = 'status-204';
    const res204 = await app.request('/v1/chat/completions', { method: 'POST', body: '{}' });
    expect(res204.status).toBe(204);
    expect(await res204.text()).toBe('');
    await Promise.all(background.splice(0));

    // 3. Streaming 200 taps single ReadableStream and archives full wire bytes.
    mode = 'stream';
    const resStream = await app.request('/v1/chat/completions', { method: 'POST', body: '{"stream":true}' });
    expect(resStream.status).toBe(200);
    expect(await resStream.text()).toBe('data: chunk1\n\ndata: [DONE]\n\n');
    await Promise.all(background.splice(0));
    expect(stubs.stored.at(-1)?.record.capture?.response).toMatchObject({
      body: { encoding: 'utf8', data: 'data: chunk1\n\ndata: [DONE]\n\n' },
      complete: true,
    });

    // 4. Client cancels stream mid-flight -> aborts active call & cleans up cleanly.
    mode = 'stream-cancel';
    upstreamAborted = false;
    const resCancel = await app.request('/v1/chat/completions', { method: 'POST', body: '{"stream":true}' });
    const reader = resCancel.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: chunk1\n\n');
    await reader.cancel('client-gone');
    await Promise.all(background.splice(0));
    expect(upstreamAborted).toBe(true);

    // 5. Pre-header panic aborts call strictly BEFORE panicResponse runs, marks dump failed, and renders pure panicResponse.
    mode = 'panic';
    upstreamAborted = false;
    signalAbortedInsidePanicResponse = false;
    panicEventOrder.length = 0;
    const resPanic = await app.request('/v1/chat/completions', { method: 'POST', body: '{}' });
    expect(resPanic.status).toBe(500);
    const panicJson = await resPanic.json() as { error: { message: string } };
    expect(panicJson.error.message).toContain('pre-header invariant boom');
    await Promise.all(background.splice(0));
    expect(upstreamAborted).toBe(true);
    expect(signalAbortedInsidePanicResponse).toBe(true);
    expect(panicEventOrder).toEqual(['upstream-aborted', 'panic-response']);
    expect(stubs.stored.at(-1)?.record.meta.error).toMatchObject({ kind: 'failed' });

    // Spot-check pure panicResponse helper directly too.
    const anthropicPanic = panicResponse(new Error('fail'), 'anthropic');
    expect(anthropicPanic.status).toBe(500);
    expect(await anthropicPanic.json()).toMatchObject({ type: 'error', error: { message: 'fail' } });
  });

  it('forwards usage deferred rejections to waitUntil while still persisting the dump archive, and forwards post-cancel in-flight stream panics to waitUntil', async () => {
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user = (await repo.users.getById(1))!;
    const up = buildCustomUpstreamRecord({ id: 'up-panic', name: 'Panic Upstream' });
    await saveUpstreamForTest(repo.upstreams, up);
    const apiKey: ApiKey = {
      id: 'key_http_panics',
      userId: user.id,
      name: 'http-panics',
      key: 'sk-http-panics',
      serverSecret: SERVER_SECRET,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      randomizeUpstreams: false,
      deletedAt: null,
      dumpRetentionSeconds: 3600,
      openaiResponsesRetentionSeconds: 0,
    };
    await repo.apiKeys.save(apiKey);

    const usagePanic = new Error('usage deferred boom');
    const lateStreamPanic = new Error('in-flight pull boom after cancel');
    let mode: 'usage-reject' | 'cancel-then-panic' = 'usage-reject';
    let releaseSecondPull!: () => void;
    let secondPullStarted!: () => void;
    const secondPullReady = new Promise<void>(resolve => { secondPullStarted = resolve; });

    const entry: HttpPipelineEntry = asEntry(gatewayBaseFacts.compose('http-panic-entry', {
      entry: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: gatewayBaseFacts.defineStage({
        name: 'http-panic-stub',
        request: {
          needs: {
            'http.url': required<string>(),
            'http.method': required<string>(),
            'http.headers': required<HttpHeaders>(),
            'http.body': required<Uint8Array | null>(),
            'serve.startedAt': required<number>(),
            auth: required<GatewayAuth>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
        execute: async (_facts, scope) => {
          if (mode === 'usage-reject') {
            return {
              http: { status: 200, headers: [['content-type', 'application/json']], body: utf8('{"ok":true}'), startedAt: performance.now() },
              usage: scope.createDeferred(async () => { throw usagePanic; }),
            };
          }

          const stream = scope.createStream<Uint8Array, HttpStreamError>(async function* () {
            yield { ok: true, value: utf8('data: first\n\n') };
            secondPullStarted();
            await new Promise<void>(resolve => { releaseSecondPull = resolve; });
            throw lateStreamPanic;
          });
          return {
            http: { status: 200, headers: [['content-type', 'text/event-stream']], body: stream, startedAt: performance.now() },
          };
        },
      }),
    }));

    const background: Promise<unknown>[] = [];
    const { app } = makeAuthedApp(repo, apiKey, user, (c, route) => servePipelineHttp(c, {
      entry,
      panicResponse: route.panicResponse,
      plugins: emptyPlugins,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => {
        // Attach a no-op observer so intentional rejections do not trigger Node unhandledRejection
        // before Promise.allSettled inspects them below.
        work.catch(() => undefined);
        background.push(work);
      },
    }));

    // 1. usage deferred rejection reaches waitUntil AND dump still persists cleanly.
    mode = 'usage-reject';
    const res1 = await app.request('/v1/chat/completions', { method: 'POST', body: '{}' });
    expect(res1.status).toBe(200);
    const settled1 = await Promise.allSettled(background.splice(0));
    expect(settled1.some(s => s.status === 'rejected' && s.reason === usagePanic)).toBe(true);
    expect(stubs.stored).toHaveLength(1);
    expect(stubs.stored[0]?.record.meta.status).toBe(200);

    // 2. Post-cancel in-flight cursor.next() panic reaches waitUntil rather than being swallowed.
    mode = 'cancel-then-panic';
    const res2 = await app.request('/v1/chat/completions', { method: 'POST', body: '{"stream":true}' });
    const reader = res2.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: first\n\n');
    const secondRead = reader.read();
    await secondPullReady;
    await reader.cancel('client-gone');
    await secondRead;
    releaseSecondPull();
    await new Promise(resolve => setTimeout(resolve, 20));
    const settled2 = await Promise.allSettled(background.splice(0));
    expect(settled2.some(s => s.status === 'rejected' && s.reason === lateStreamPanic)).toBe(true);
  });
});

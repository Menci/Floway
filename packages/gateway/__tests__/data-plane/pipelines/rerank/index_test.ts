import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../src/data-plane/pipelines/common/lib/http-host.ts';
import { createRerankEntry } from '../../../../src/data-plane/pipelines/rerank/index.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import { MODEL_CATALOG_REVISION } from '../../../../src/repo/models-cache-contract.ts';
import { initBackgroundSchedulerResolver } from '../../../../src/runtime/background.ts';
import { initGatewayRuntimeBindingsResolver } from '../../../../src/runtime/bindings.ts';
import { saveUpstreamForTest } from '../../../repo/upstreams.ts';
import { trackBackground } from '../../../test-utils/background-tracker.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
  withUpstreamRegistrations,
} from '../common/test-fixtures.ts';
import { compose, defineTerminal, ok, optional, required } from '@floway-dev/pipeline';
import { initEnv, initExternalResourceFetcher, initRuntimeKind } from '@floway-dev/platform';
import type {
  ModelPricing,
  RerankSourceProtocol,
  RerankTarget,
} from '@floway-dev/protocols/common';
import type { CanonicalRerankRequest } from '@floway-dev/protocols/rerank';
import {
  OPTIONAL_FLAG_IDS,
  protocolOpSpaces,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type FlagDefaults,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
  type UpstreamRegistration,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const EMPTY_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const makeRerankUpstream = (id: string, sortOrder = 0): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Rerank ${id}`,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {},
  state: null,
});

const seedRerankModel = async (
  env: ReturnType<typeof createTestPipelineEnv>,
  target: RerankTarget,
  options: { upstreamId?: string; sortOrder?: number; pricing?: ModelPricing } = {},
): Promise<void> => {
  const upstreamId = options.upstreamId ?? 'up_rerank';
  await saveUpstreamForTest(env.repo.upstreams, makeRerankUpstream(upstreamId, options.sortOrder ?? 0));
  const stored = (await env.repo.upstreams.getById(upstreamId))!;
  await env.repo.upstreams.publishModelsRefresh({
    id: upstreamId,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: [{
      source: 'manual',
      model: makeTestUpstreamModel({
        id: 'public-reranker',
        upstreamModelId: 'raw-reranker',
        kind: 'rerank',
        endpoints: { rerank: {} },
        rerankTarget: target,
        ...(options.pricing !== undefined ? { pricing: options.pricing } : {}),
      }),
    }],
  });
};

const createMockRerankRegistration = (
  handler: (input: { upstream: UpstreamSnapshot; payload: CanonicalRerankRequest }) => UpstreamPipelineResponse<'rerank'>,
): UpstreamRegistration => {
  const pipeline = compose({
    name: 'mock:rerank',
    spaces: [upstreamSpace, protocolOpSpaces.rerank],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [defineTerminal({
      name: 'mock:rerank',
      request: {
        upstream: required<UpstreamSnapshot>(),
        payload: required<CanonicalRerankRequest>(),
      },
      response: {
        response: required<UpstreamPipelineResponse<'rerank'>['response']>(),
        'outbound.http.head': required<UpstreamPipelineResponse<'rerank'>['outbound.http.head']>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
      execute: async req => ({
        'outbound.http.dialStartedAt': performance.now(),
        ...handler({
          upstream: req.upstream,
          payload: req.payload,
        }),
      }),
    })],
  });
  return {
    kind: 'custom',
    defaultFlags: EMPTY_FLAG_DEFAULTS,
    pipelines: { rerank: pipeline },
    getModels: async () => [],
  };
};

const mountRerankApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  sourceProtocol: RerankSourceProtocol,
  registrations: readonly UpstreamRegistration[],
  bg: Promise<unknown>[],
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initExternalResourceFetcher(async () => new Response(null, { status: 404 }));
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const entry = withUpstreamRegistrations(registrations, () => createRerankEntry(sourceProtocol));
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    await next();
  });
  app.post('/rerank', c => servePipelineHttp(c, { entry }));
  return app;
};

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('pipelines/rerank', () => {
  it('passes same-protocol bytes verbatim, bills token usage, and falls back to request-only on malformed 2xx JSON', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedRerankModel(env, { protocol: 'jina-v1' }, {
      pricing: { entries: [{ rates: { input_tokens: '0.0000005' } }] },
    });

    const payload = {
      model: 'raw-reranker',
      object: 'list',
      usage: { total_tokens: 18 },
      results: [{ index: 0, relevance_score: 0.8, vendor_ext: true }],
      vendor_top: 'kept',
    };
    const rawBody = JSON.stringify(payload);

    const app = mountRerankApp(env, 'jina-v1', [createMockRerankRegistration(() => ({
      'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
      response: ok({ kind: 'json', value: payload }),
    }))], bg);

    const res = await app.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({ model: 'public-reranker', query: 'q', documents: ['one'] }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(rawBody);
    await Promise.all(bg);

    const [usage] = await env.repo.usage.listAll();
    expect(usage!.metrics).toEqual([{ metric: 'input_tokens', quantity: '18', unitPrice: '0.0000005' }]);

    // Malformed same-protocol 2xx body: forwards original text verbatim and bills request-only.
    const envBad = createTestPipelineEnv();
    const bgBad: Promise<unknown>[] = [];
    await seedRerankModel(envBad, { protocol: 'jina-v1' });
    const badApp = mountRerankApp(envBad, 'jina-v1', [createMockRerankRegistration(() => ({
      'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
      response: ok({ kind: 'text', text: '{not-json' }),
    }))], bgBad);
    const badRes = await badApp.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({ model: 'public-reranker', query: 'q', documents: ['one'] }),
    });
    expect(badRes.status).toBe(200);
    expect(await badRes.text()).toBe('{not-json');
    await Promise.all(bgBad);
    expect((await envBad.repo.usage.listAll())[0]!.metrics).toEqual([]);
    expect((await envBad.repo.performance.listAll())[0]!.errorsNoOutput).toBe(0);
  });

  it('translates cross-dialect responses, rejects target-incompatible requests, and bills search units + tokens', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedRerankModel(env, { protocol: 'cohere-v2' }, {
      pricing: { entries: [{ rates: { rerank_searches: '0.002' } }] },
    });

    let dispatchCount = 0;
    const plugin = createMockRerankRegistration(() => {
      dispatchCount += 1;
      return {
        'outbound.http.head': ok({
          status: 200,
          headers: [['content-type', 'application/json'], ['x-api-warning', 'trial quota']],
        }),
        response: ok({
          kind: 'json',
          value: {
            id: 'req-1',
            results: [{ index: 1, relevance_score: 0.9 }],
            meta: { billed_units: { search_units: 3 }, tokens: { input_tokens: 20 } },
          },
        }),
      };
    });

    const cohereV1App = mountRerankApp(env, 'cohere-v1', [plugin], bg);
    const res = await cohereV1App.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-reranker',
        query: 'q',
        documents: [{ title: 'one', text: 'first' }, { title: 'two', text: 'second' }],
        top_n: 1,
        return_documents: true,
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-api-warning')).toBe('trial quota');
    expect(await res.json()).toEqual({
      id: 'req-1',
      results: [{ index: 1, relevance_score: 0.9, document: { title: 'two', text: 'second' } }],
      meta: { billed_units: { search_units: 3 }, tokens: { input_tokens: 20 } },
    });

    // Target-incompatible source controls return 400 without dispatching.
    const jinaApp = mountRerankApp(env, 'jina-v1', [plugin], bg);
    const incompatRes = await jinaApp.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-reranker',
        query: 'q',
        documents: ['one'],
        return_embeddings: true,
      }),
    });
    expect(incompatRes.status).toBe(400);
    expect(await incompatRes.json()).toMatchObject({
      error: {
        message: 'Model public-reranker does not support this rerank request: return_embeddings=true requires a Jina target.',
        type: 'api_error',
      },
    });
    expect(dispatchCount).toBe(1);

    await Promise.all(bg);
    const [usage] = await env.repo.usage.listAll();
    expect(usage!.metrics).toEqual([
      { metric: 'input_tokens', quantity: '20', unitPrice: null },
      { metric: 'rerank_searches', quantity: '3', unitPrice: '0.002' },
    ]);
    const [perf] = await env.repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'rerank', requests: 1, errorsNoOutput: 0 });
  });

  it('converts cross-dialect out-of-range result.index into an ordinary 502 upstream error with failed perf, billed usage, and dump', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedRerankModel(env, { protocol: 'jina-v1' });

    const plugin = createMockRerankRegistration(() => ({
      'outbound.http.head': ok({
        status: 200,
        headers: [['content-type', 'application/json'], ['x-upstream-id', 'jina-bad-index']],
      }),
      response: ok({
        kind: 'json',
        value: {
          model: 'raw-reranker',
          object: 'list',
          usage: { total_tokens: 7 },
          // Index 5 is outside the 1-document request array!
          results: [{ index: 5, relevance_score: 0.9 }],
        },
      }),
    }));

    const app = mountRerankApp(env, 'voyage-v1', [plugin], bg);
    const res = await app.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-reranker',
        query: 'q',
        documents: ['only-one'],
        return_documents: true,
      }),
    });

    expect(res.status).toBe(502);
    expect(res.headers.get('x-upstream-id')).toBe('jina-bad-index');
    const errBody = await res.json() as { error: { message: string } };
    expect(errBody.error.message).toContain('index 5 is outside the request documents array');

    await Promise.all(bg);

    const [usage] = await env.repo.usage.listAll();
    expect(usage!.requests).toBe(1);
    expect(usage!.metrics).toEqual([{ metric: 'input_tokens', quantity: '7', unitPrice: null }]);

    const [perf] = await env.repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'rerank', requests: 1, errorsNoOutput: 1 });

    expect(env.dumpStubs.stored).toHaveLength(1);
    expect(env.dumpStubs.stored[0]!.record.meta).toMatchObject({
      status: 502,
      model: 'public-reranker',
      error: { kind: 'upstream' },
    });

    // Failover: candidate 1 returns broken cross-dialect 200 -> ordinary 502 -> fails over to candidate 2.
    const envFailover = createTestPipelineEnv();
    const bgFailover: Promise<unknown>[] = [];
    await seedRerankModel(envFailover, { protocol: 'jina-v1' }, { upstreamId: 'up_bad', sortOrder: 1 });
    await seedRerankModel(envFailover, { protocol: 'jina-v1' }, { upstreamId: 'up_good', sortOrder: 2 });

    const triedUpstreams: string[] = [];
    const failoverApp = mountRerankApp(envFailover, 'voyage-v1', [createMockRerankRegistration(({ upstream }) => {
      triedUpstreams.push(upstream.id);
      if (upstream.id === 'up_bad') {
        return {
          'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
          response: ok({
            kind: 'json',
            value: {
              model: 'raw-reranker',
              object: 'list',
              results: [{ index: 99, relevance_score: 0.9 }],
            },
          }),
        };
      }
      return {
        'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
        response: ok({
          kind: 'json',
          value: {
            model: 'raw-reranker',
            object: 'list',
            usage: { total_tokens: 5 },
            results: [{ index: 0, relevance_score: 0.95 }],
          },
        }),
      };
    })], bgFailover);

    const failoverRes = await failoverApp.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-reranker',
        query: 'q',
        documents: ['doc-a'],
        return_documents: true,
      }),
    });
    expect(failoverRes.status).toBe(200);
    expect(triedUpstreams).toEqual(['up_bad', 'up_good']);
    expect(await failoverRes.json()).toMatchObject({
      object: 'list',
      data: [{ index: 0, relevance_score: 0.95, document: 'doc-a' }],
    });
    await Promise.all(bgFailover);
    const failoverPerf = await envFailover.repo.performance.listAll();
    expect(failoverPerf.find(r => r.upstream === 'up_bad')?.errorsNoOutput).toBe(1);
    expect(failoverPerf.find(r => r.upstream === 'up_good')?.errorsNoOutput).toBe(0);
  });
});

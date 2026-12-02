import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../src/data-plane/http/routes-table.ts';
import {
  servePipelineHttp,
  type HttpPipelineEntry,
} from '../../../../src/data-plane/http/serve-pipeline-http.ts';
import { encodeUtf8 } from '../../../../src/data-plane/pipelines/common/lib/body-reader.ts';
import { createGatewayServices } from '../../../../src/data-plane/pipelines/common/services.ts';
import { createRerankHttpPipeline } from '../../../../src/data-plane/pipelines/rerank/rerank/http.ts';
import { openDumpAccumulator } from '../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../src/repo/types.ts';
import { flagDefaultsForKind } from '../../../../src/upstreams/plugins.ts';
import { installDumpStubs } from '../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import type { ModelPricing, RerankSourceProtocol, RerankTarget } from '@floway-dev/protocols/common';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import {
  createUpstreamDialStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  httpTerminal,
  joinBaseAndPath,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = '44'.repeat(32);

const makeRerankPlugin = (): UpstreamPlugin => {
  const space = upstreamOperationFacts<'rerank'>();
  const pipeline = space.compose('test-custom:rerank', {
    entry: upstreamEntrySlots<'rerank'>(),
    exit: upstreamExitSlots<'rerank'>(),
    stages: [
      createUpstreamDialStage<'rerank'>({
        name: 'test-custom:rerank:dial',
        prepare: ({ upstream, model, payload, 'http.headers': headers }) => {
          const target = model.rerankTarget!;
          const body = serializeRerankRequest(target.protocol, model.upstreamModelId, payload);
          const baseUrl = (upstream.config as { baseUrl: string }).baseUrl;
          return {
            ok: true,
            value: {
              url: joinBaseAndPath(baseUrl, target.path ?? DEFAULT_RERANK_PATHS[target.protocol]),
              headers: [...headers, ['content-type', 'application/json']],
              body: encodeJsonBody(body),
            },
          };
        },
        parse: defaultParseResponseConfig('rerank'),
      }),
    ],
    ending: httpTerminal,
  });

  return {
    kind: 'custom',
    defaultFlags: flagDefaultsForKind('custom'),
    pipelines: { rerank: pipeline },
    getModels: async () => [],
  };
};

const setupRerankApp = async (
  fetcher: Fetcher,
  upstreams: ReadonlyArray<{
    readonly id: string;
    readonly baseUrl: string;
    readonly sortOrder?: number;
    readonly target: RerankTarget;
    readonly pricing?: ModelPricing;
  }>,
) => {
  const repo = new InMemoryRepo();
  const user: User = (await repo.users.getById(1))!;
  const apiKey: ApiKey = {
    id: 'key_rerank',
    userId: user.id,
    name: 'rerank-key',
    key: 'sk-rerank-key',
    serverSecret: SERVER_SECRET,
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    randomizeUpstreams: false,
    deletedAt: null,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  };
  await repo.apiKeys.save(apiKey);

  for (const spec of upstreams) {
    const upstream: UpstreamRecord = {
      id: spec.id,
      kind: 'custom',
      name: spec.id,
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: spec.sortOrder ?? 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      config: { baseUrl: spec.baseUrl, apiKey: 'sk-rerank', endpoints: {}, ingressHeadersRules: [] },
      state: null,
      flagOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 210,
    };
    const model: UpstreamModel = {
      id: 'public-reranker',
      upstreamModelId: 'raw-reranker',
      limits: {},
      kind: 'rerank',
      endpoints: { rerank: {} },
      rerankTarget: spec.target,
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
      ...(spec.pricing === undefined ? {} : { pricing: spec.pricing }),
    };
    await repo.upstreams.insert({
      upstream,
      modelsWrite: {
        models: [{ model, source: 'manual' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });
  }

  const plugins = { custom: makeRerankPlugin() } as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
  const services = createGatewayServices({
    repo,
    runtimeLocation: 'TEST',
    plugins,
    serverSecret: SERVER_SECRET,
    fetcher: async () => fetcher,
    unwrappedFetcher: async () => fetcher,
  });
  const background: Promise<unknown>[] = [];

  const entries: Record<RerankSourceProtocol, HttpPipelineEntry> = {
    'cohere-v1': asEntry(createRerankHttpPipeline('cohere-v1', plugins)),
    'cohere-v2': asEntry(createRerankHttpPipeline('cohere-v2', plugins)),
    'jina-v1': asEntry(createRerankHttpPipeline('jina-v1', plugins)),
    'voyage-v1': asEntry(createRerankHttpPipeline('voyage-v1', plugins)),
  };

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    await next();
  });
  const mount = (path: string, dialect: RerankSourceProtocol, routeId: 'cohereV1Rerank' | 'cohereV2Rerank' | 'jinaV1Rerank' | 'voyageV1Rerank') => {
    app.post(path, c => servePipelineHttp(c, {
      entry: entries[dialect],
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID[routeId].panicResponse,
      plugins,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => { background.push(work); },
      services,
    }));
  };
  mount('/v1/rerank', 'cohere-v1', 'cohereV1Rerank');
  mount('/v2/rerank', 'cohere-v2', 'cohereV2Rerank');
  mount('/jina/v1/rerank', 'jina-v1', 'jinaV1Rerank');
  mount('/voyage/v1/rerank', 'voyage-v1', 'voyageV1Rerank');

  const flush = async () => {
    await Promise.all(background.splice(0));
  };

  return { app, repo, flush };
};

describe('rerank/rerank static dialect pipelines', () => {
  it('translates across all 4 static dialects, preserves same-dialect extensions, and records search_units / input_tokens and rerank perf', async () => {
    let lastUrl = '';
    let lastBody: unknown;
    const fetcher: Fetcher = async (url, init) => {
      lastUrl = url;
      lastBody = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
      if (url.endsWith('/v2/rerank')) {
        return new Response(JSON.stringify({
          id: 'req-1',
          results: [{ index: 1, relevance_score: 0.9 }],
          meta: { billed_units: { search_units: 3 }, tokens: { input_tokens: 20 } },
        }), { status: 200, headers: { 'content-type': 'application/json', 'x-api-warning': 'trial' } });
      }
      return Response.json({
        model: 'raw-reranker',
        object: 'list',
        usage: { total_tokens: 18 },
        results: [{ index: 0, relevance_score: 0.8, document: { text: 'one' }, vendor_result: true }],
        vendor_response: true,
      });
    };

    // 1. Cohere v1 -> Cohere v2 cross-dialect translation + Cohere v2 same-dialect.
    const env1 = await setupRerankApp(fetcher, [{
      id: 'up-cohere',
      baseUrl: 'https://cohere.test',
      target: { protocol: 'cohere-v2' },
      pricing: { entries: [{ rates: { rerank_searches: '0.002' } }] },
    }]);

    const resV1 = await env1.app.request('/v1/rerank', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-reranker',
        query: 'query',
        documents: [{ title: 'one', text: 'first' }, { title: 'two', text: 'second' }],
        top_n: 1,
        return_documents: true,
      }),
    });
    expect(resV1.status).toBe(200);
    expect(resV1.headers.get('x-api-warning')).toBe('trial');
    expect(await resV1.json()).toEqual({
      id: 'req-1',
      results: [{ index: 1, relevance_score: 0.9, document: { title: 'two', text: 'second' } }],
      meta: { billed_units: { search_units: 3 }, tokens: { input_tokens: 20 } },
    });
    expect(lastUrl).toBe('https://cohere.test/v2/rerank');
    expect(lastBody).toEqual({
      model: 'raw-reranker',
      query: 'query',
      documents: ['first', 'second'],
      top_n: 1,
    });

    // Cohere v2 same-dialect passes through verbatim.
    const resV2 = await env1.app.request('/v2/rerank', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'public-reranker', query: 'query', documents: ['a', 'b'] }),
    });
    expect(resV2.status).toBe(200);
    await env1.flush();

    const usage1 = await env1.repo.usage.listAll();
    expect(usage1).toHaveLength(1);
    expect(usage1[0]?.requests).toBe(2);
    expect(usage1[0]?.metrics).toEqual([
      { metric: 'input_tokens', quantity: '40', unitPrice: null },
      { metric: 'rerank_searches', quantity: '6', unitPrice: '0.002' },
    ]);
    const [perf1] = await env1.repo.performance.listAll();
    expect(perf1).toMatchObject({ operation: 'rerank', requests: 2, neutral: 2, errorsNoOutput: 0 });

    // 2. Jina v1 same-dialect preserves vendor extensions + Voyage v1 -> Jina v1 translates cleanly.
    const env2 = await setupRerankApp(fetcher, [{
      id: 'up-jina',
      baseUrl: 'https://jina.test',
      target: { protocol: 'jina-v1' },
      pricing: { entries: [{ rates: { input_tokens: '0.0000005' } }] },
    }]);

    const resJina = await env2.app.request('/jina/v1/rerank', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-reranker',
        query: 'query',
        documents: ['one'],
        vendor_request: { enabled: true },
      }),
    });
    expect(resJina.status).toBe(200);
    expect(await resJina.json()).toMatchObject({ vendor_response: true });
    expect(lastBody).toMatchObject({ vendor_request: { enabled: true } });

    const resVoyage = await env2.app.request('/voyage/v1/rerank', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'public-reranker', query: 'query', documents: ['one'], return_documents: true }),
    });
    expect(resVoyage.status).toBe(200);
    expect(await resVoyage.json()).toEqual({
      object: 'list',
      model: 'raw-reranker',
      usage: { total_tokens: 18 },
      data: [{ index: 0, relevance_score: 0.8, document: 'one' }],
    });
    await env2.flush();
    const usage2 = await env2.repo.usage.listAll();
    expect(usage2[0]?.requests).toBe(2);
    expect(usage2[0]?.metrics).toEqual([{ metric: 'input_tokens', quantity: '36', unitPrice: '0.0000005' }]);
  });

  it('turns cross-dialect parse failures into ordinary 502 error outcomes at egress (enabling failover, recording perf failure & observed usage) and rejects incompatible controls with 400', async () => {
    let calls = 0;
    const fetcher: Fetcher = async url => {
      calls += 1;
      if (url.startsWith('https://broken.test')) {
        return Response.json({
          model: 'raw-reranker',
          object: 'list',
          usage: { total_tokens: 7 },
          results: [{ relevance_score: 0.8 }], // Missing required `index`
        });
      }
      return Response.json({
        model: 'raw-reranker',
        object: 'list',
        usage: { total_tokens: 11 },
        results: [{ index: 0, relevance_score: 0.95 }],
      });
    };

    // Single broken cross-dialect candidate -> ordinary 502 error outcome + perf errorsNoOutput=1 + observed usage retained.
    const envBroken = await setupRerankApp(fetcher, [{
      id: 'up-broken',
      baseUrl: 'https://broken.test',
      target: { protocol: 'jina-v1' },
    }]);
    const res502 = await envBroken.app.request('/voyage/v1/rerank', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'public-reranker', query: 'query', documents: ['one'] }),
    });
    expect(res502.status).toBe(502);
    await envBroken.flush();
    expect((await envBroken.repo.performance.listAll())[0]).toMatchObject({ operation: 'rerank', errorsNoOutput: 1, neutral: 0 });
    expect((await envBroken.repo.usage.listAll())[0]?.metrics).toEqual([{ metric: 'input_tokens', quantity: '7', unitPrice: null }]);

    // Broken primary + healthy backup -> cross-dialect parse failure triggers failover to healthy backup!
    const envFailover = await setupRerankApp(fetcher, [
      { id: 'up-broken', baseUrl: 'https://broken.test', sortOrder: 1, target: { protocol: 'jina-v1' } },
      { id: 'up-healthy', baseUrl: 'https://healthy.test', sortOrder: 2, target: { protocol: 'jina-v1' } },
    ]);
    const resRecovered = await envFailover.app.request('/voyage/v1/rerank', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'public-reranker', query: 'query', documents: ['one'] }),
    });
    expect(resRecovered.status).toBe(200);
    expect(await resRecovered.json()).toMatchObject({ data: [{ index: 0, relevance_score: 0.95 }] });
    await envFailover.flush();

    // Target-incompatible controls -> 400 without dispatching upstream.
    calls = 0;
    const envIncompat = await setupRerankApp(fetcher, [{
      id: 'up-cohere',
      baseUrl: 'https://cohere.test',
      target: { protocol: 'cohere-v2' },
    }]);
    const resIncompat = await envIncompat.app.request('/jina/v1/rerank', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'public-reranker', query: 'query', documents: ['one'], return_embeddings: true }),
    });
    expect(resIncompat.status).toBe(400);
    expect(calls).toBe(0);
  });

  it('writes zero usage rows on cross-dialect return_documents index bounds 502 when upstream omits usage', async () => {
    const fetcher: Fetcher = async () => Response.json({
      id: 'req-oob',
      results: [{ index: 5, relevance_score: 0.9 }],
    });

    const env = await setupRerankApp(fetcher, [{
      id: 'up-cohere-oob',
      baseUrl: 'https://cohere-oob.test',
      target: { protocol: 'cohere-v2' },
    }]);

    const res = await env.app.request('/v1/rerank', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-reranker',
        query: 'query',
        documents: ['only-doc'],
        return_documents: true,
      }),
    });
    expect(res.status).toBe(502);
    await env.flush();
    expect((await env.repo.performance.listAll())[0]).toMatchObject({ operation: 'rerank', errorsNoOutput: 1, neutral: 0 });
    expect(await env.repo.usage.listAll()).toHaveLength(0);
  });

  it('returns 499 with dump.meta.error === null when aborted during an upstream error outcome', async () => {
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const controller = new AbortController();
    const fetcher: Fetcher = async () => {
      controller.abort('client-disconnected');
      return Response.json(
        { error: { message: 'upstream failed after abort', type: 'server_error' } },
        { status: 500 },
      );
    };

    const { repo } = await setupRerankApp(fetcher, [{
      id: 'up-rerank-abort',
      baseUrl: 'https://rerank-abort.test',
      target: { protocol: 'cohere-v2' },
    }]);
    const user: User = (await repo.users.getById(1))!;
    const apiKey: ApiKey = { ...(await repo.apiKeys.getById('key_rerank'))!, dumpRetentionSeconds: 3600 };
    const dump = openDumpAccumulator({
      apiKey,
      method: 'POST',
      path: '/v1/rerank',
      headers: [],
      requestBody: new Uint8Array(0),
      repo,
    })!;
    const errorSpy = vi.spyOn(dump, 'error');
    const plugins = { custom: makeRerankPlugin() } as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
    const services = createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: SERVER_SECRET,
      dump,
      fetcher: async () => fetcher,
      unwrappedFetcher: async () => fetcher,
    });
    const waitUntilWork: Promise<unknown>[] = [];
    const host = createHostScope({ signal: controller.signal, waitUntil: p => { waitUntilWork.push(p); } });
    const entry = asEntry(createRerankHttpPipeline('cohere-v1', plugins));
    const call = host.run(entry, {
      'http.url': 'https://gateway.test/v1/rerank',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encodeUtf8(JSON.stringify({ model: 'public-reranker', query: 'q', documents: ['a'] })),
      'serve.startedAt': performance.now(),
      auth: { apiKey, user },
    }, { services });
    const answer = await call;
    host.discard(call);
    host.close();
    await Promise.all(waitUntilWork);

    expect(answer.http?.status).toBe(499);
    expect(answer.http?.headers).toEqual([]);
    expect(answer.http?.body).toEqual(new Uint8Array());
    expect(errorSpy).not.toHaveBeenCalled();

    const beforeWrite = stubs.stored.length;
    await dump.write({ status: 499, headers: [] });
    expect(stubs.stored[beforeWrite]?.record.meta.error).toBeNull();
    expect(await repo.performance.listAll()).toHaveLength(0);
  });
});

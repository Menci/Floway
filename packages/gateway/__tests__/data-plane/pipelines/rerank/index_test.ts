import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../src/data-plane/hosts/http.ts';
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
import { compose, defineTerminal, optional, required } from '@floway-dev/pipeline';
import { initEnv, initExternalResourceFetcher, initRuntimeKind } from '@floway-dev/platform';
import type {
  ModelPricing,
  RerankSourceProtocol,
  RerankTarget,
} from '@floway-dev/protocols/common';
import {
  parseRerankResponse,
  type CanonicalRerankRequest,
} from '@floway-dev/protocols/rerank';
import {
  OPTIONAL_FLAG_IDS,
  operationOk,
  protocolOpSpaces,
  OPERATION_RESPONSE,
  rawErrorResponse,
  UPSTREAM_RERANK_REQUEST,
  upstreamSpace,
  type FlagDefaults,
  type OperationResponse,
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
  handler: (input: {
    upstream: UpstreamSnapshot;
    payload: CanonicalRerankRequest;
    target: RerankTarget;
  }) => OperationResponse<'rerank'>,
): UpstreamRegistration => {
  const pipeline = compose({
    name: 'mock:rerank',
    spaces: [upstreamSpace, protocolOpSpaces.rerank],
    request: { ...UPSTREAM_RERANK_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [defineTerminal({
      name: 'mock:rerank',
      request: {
        upstream: required<UpstreamSnapshot>(),
        payload: required<CanonicalRerankRequest>(),
        rerankTarget: required<RerankTarget>(),
      },
      response: {
        response: required<OperationResponse<'rerank'>['response']>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
      execute: async req => ({
        'outbound.http.dialStartedAt': performance.now(),
        ...handler({
          upstream: req.upstream,
          payload: req.payload,
          target: req.rerankTarget,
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
  const rerank = withUpstreamRegistrations(registrations, () => createRerankEntry(sourceProtocol));
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    await next();
  });
  app.post('/rerank', c => servePipelineHttp(c, rerank));
  return app;
};

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('pipelines/rerank', () => {
  it('passes same-protocol canonical.raw verbatim, bills token usage, and leaves malformed 2xx decode errors unbilled', async () => {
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

    const app = mountRerankApp(env, 'jina-v1', [createMockRerankRegistration(({ target }) => ({
      response: operationOk(
        { status: 200, headers: [['content-type', 'application/json']] },
        parseRerankResponse(target.protocol, payload),
      ),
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

    // Malformed 2xx body rejected by upstream decode-protocol-response as 502 raw Err
    // sits below target metering: does NOT bill usage, records failed performance, and
    // wraps the error text in the source dialect's protocol envelope.
    const envBad = createTestPipelineEnv();
    const bgBad: Promise<unknown>[] = [];
    await seedRerankModel(envBad, { protocol: 'jina-v1' });
    const badApp = mountRerankApp(envBad, 'jina-v1', [createMockRerankRegistration(() => rawErrorResponse(
      { status: 502, headers: [['content-type', 'application/json'], ['x-upstream-trace', 'bad-2xx']] },
      { kind: 'text', text: 'Rerank response body must be valid JSON' },
    ))], bgBad);
    const badRes = await badApp.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({ model: 'public-reranker', query: 'q', documents: ['one'] }),
    });
    expect(badRes.status).toBe(502);
    expect(badRes.headers.get('x-upstream-trace')).toBe('bad-2xx');
    expect(await badRes.json()).toEqual({ detail: 'Rerank response body must be valid JSON' });
    await Promise.all(bgBad);
    expect(await envBad.repo.usage.listAll()).toHaveLength(0);
    expect((await envBad.repo.performance.listAll())[0]!.errorsNoOutput).toBe(1);
    expect(envBad.dumpStubs.stored[0]!.record.meta).toMatchObject({ status: 502, error: { kind: 'upstream' } });
  });

  it('translates cross-dialect responses, rejects target-incompatible requests in protocol-native envelope, and bills search units + tokens', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedRerankModel(env, { protocol: 'cohere-v2' }, {
      pricing: { entries: [{ rates: { rerank_searches: '0.002' } }] },
    });

    let dispatchCount = 0;
    let seenTarget: RerankTarget | undefined;
    const plugin = createMockRerankRegistration(({ target }) => {
      dispatchCount += 1;
      seenTarget = target;
      return {
        response: operationOk(
          {
            status: 200,
            headers: [['content-type', 'application/json'], ['x-api-warning', 'trial quota']],
          },
          parseRerankResponse(target.protocol, {
            id: 'req-1',
            results: [{ index: 1, relevance_score: 0.9 }],
            meta: { billed_units: { search_units: 3 }, tokens: { input_tokens: 20 } },
          }),
        ),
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
    expect(seenTarget).toEqual({ protocol: 'cohere-v2' });
    expect(await res.json()).toEqual({
      id: 'req-1',
      results: [{ index: 1, relevance_score: 0.9, document: { title: 'two', text: 'second' } }],
      meta: { billed_units: { search_units: 3 }, tokens: { input_tokens: 20 } },
    });

    // Target-incompatible source controls return 400 in Jina's native `{ detail }` envelope without dispatching.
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
    expect(await incompatRes.json()).toEqual({
      detail: 'Model public-reranker does not support this rerank request: return_embeddings=true requires a Jina target.',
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

  it('converts cross-dialect out-of-range result.index into a 502 protocol-native error after metering canonical usage and fails over', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedRerankModel(env, { protocol: 'jina-v1' });

    const plugin = createMockRerankRegistration(({ target }) => ({
      response: operationOk(
        {
          status: 200,
          headers: [['content-type', 'application/json'], ['x-upstream-id', 'jina-bad-index']],
        },
        parseRerankResponse(target.protocol, {
          model: 'raw-reranker',
          object: 'list',
          usage: { total_tokens: 7 },
          // Index 5 is valid structurally in canonical response, but outside the 1-document request array.
          results: [{ index: 5, relevance_score: 0.9 }],
        }),
      ),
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
    expect(await res.json()).toMatchObject({
      detail: expect.stringContaining('index 5 is outside the request documents array'),
      provider_specific_fields: {
        type: 'internal_error',
        name: 'Error',
        stack: expect.any(String),
      },
    });

    await Promise.all(bg);

    // Target metering sits below translate-response, so the valid 2xx canonical response is billed.
    const [usage] = await env.repo.usage.listAll();
    expect(usage!.requests).toBe(1);
    expect(usage!.metrics).toEqual([{ metric: 'input_tokens', quantity: '7', unitPrice: null }]);

    const [perf] = await env.repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'rerank', requests: 1, errorsNoOutput: 0 });

    expect(env.dumpStubs.stored).toHaveLength(1);
    expect(env.dumpStubs.stored[0]!.record.meta).toMatchObject({
      status: 502,
      model: 'public-reranker',
      error: { kind: 'upstream' },
    });

    // Failover: candidate 1 returns broken cross-dialect 200 -> 502 render error -> fails over to candidate 2.
    const envFailover = createTestPipelineEnv();
    const bgFailover: Promise<unknown>[] = [];
    await seedRerankModel(envFailover, { protocol: 'jina-v1' }, { upstreamId: 'up_bad', sortOrder: 1 });
    await seedRerankModel(envFailover, { protocol: 'jina-v1' }, { upstreamId: 'up_good', sortOrder: 2 });

    const triedUpstreams: string[] = [];
    const failoverApp = mountRerankApp(envFailover, 'voyage-v1', [createMockRerankRegistration(({ upstream, target }) => {
      triedUpstreams.push(upstream.id);
      if (upstream.id === 'up_bad') {
        return {
          response: operationOk(
            { status: 200, headers: [['content-type', 'application/json']] },
            parseRerankResponse(target.protocol, {
              model: 'raw-reranker',
              object: 'list',
              results: [{ index: 99, relevance_score: 0.9 }],
            }),
          ),
        };
      }
      return {
        response: operationOk(
          { status: 200, headers: [['content-type', 'application/json']] },
          parseRerankResponse(target.protocol, {
            model: 'raw-reranker',
            object: 'list',
            usage: { total_tokens: 5 },
            results: [{ index: 0, relevance_score: 0.95 }],
          }),
        ),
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
    expect(failoverPerf.find(r => r.upstream === 'up_bad')).toMatchObject({ requests: 1, errorsNoOutput: 0 });
    expect(failoverPerf.find(r => r.upstream === 'up_good')).toMatchObject({ requests: 1, errorsNoOutput: 0 });
  });

  it.each([
    { protocol: 'cohere-v1', messageField: 'message' },
    { protocol: 'cohere-v2', messageField: 'message' },
    { protocol: 'jina-v1', messageField: 'detail' },
    { protocol: 'voyage-v1', messageField: 'detail' },
  ] as const)('emits $protocol protocol error envelopes for gateway errors, non-JSON wrapping, and panics', async ({ protocol, messageField }) => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedRerankModel(env, { protocol: 'jina-v1' });
    await saveUpstreamForTest(env.repo.upstreams, makeRerankUpstream('up_chat_only', 10));
    const chatStored = (await env.repo.upstreams.getById('up_chat_only'))!;
    await env.repo.upstreams.publishModelsRefresh({
      id: 'up_chat_only',
      version: chatStored.version,
      revision: MODEL_CATALOG_REVISION,
      fetchedAt: Date.now(),
      models: [{
        source: 'manual',
        model: makeTestUpstreamModel({
          id: 'chat-only-model',
          upstreamModelId: 'chat-only-model',
          kind: 'chat',
          endpoints: { openaiChatCompletions: {} },
        }),
      }],
    });

    const validBody = JSON.stringify({ model: 'public-reranker', query: 'q', documents: ['doc-a'] });

    // 1. 400 parse error + 404 missing model + 400 unsupported model + 503 non-JSON wrap.
    const app = mountRerankApp(env, protocol, [createMockRerankRegistration(() => rawErrorResponse(
      { status: 503, headers: [['content-type', 'text/plain']] },
      { kind: 'text', text: 'upstream plain error' },
    ))], bg);

    const parseRes = await app.request('http://localhost/rerank', { method: 'POST', body: '{bad' });
    expect(parseRes.status).toBe(400);
    const parseBody = await parseRes.json() as Record<string, unknown>;
    expect(typeof parseBody[messageField]).toBe('string');
    expect('error' in parseBody).toBe(false);

    const missingRes = await app.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({ model: 'missing-reranker', query: 'q', documents: ['doc-a'] }),
    });
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toEqual({
      [messageField]: 'Model missing-reranker is not available on any configured upstream.',
    });

    const unsupportedModelRes = await app.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({ model: 'chat-only-model', query: 'q', documents: ['doc-a'] }),
    });
    expect(unsupportedModelRes.status).toBe(400);
    expect(await unsupportedModelRes.json()).toEqual({
      [messageField]: 'Model chat-only-model does not support rerank.',
    });

    const nonJsonRes = await app.request('http://localhost/rerank', { method: 'POST', body: validBody });
    expect(nonJsonRes.status).toBe(503);
    expect(await nonJsonRes.json()).toEqual({ [messageField]: 'upstream plain error' });

    // 2. 400 unsupported upstream when registration omits `rerank` pipeline.
    const unsupportedUpstreamApp = mountRerankApp(env, protocol, [{
      kind: 'custom',
      defaultFlags: EMPTY_FLAG_DEFAULTS,
      pipelines: {},
      getModels: async () => [],
    }], bg);
    const unsupportedUpstreamRes = await unsupportedUpstreamApp.request('http://localhost/rerank', {
      method: 'POST',
      body: validBody,
    });
    expect(unsupportedUpstreamRes.status).toBe(400);
    expect(await unsupportedUpstreamRes.json()).toEqual({
      [messageField]: "Upstream kind 'custom' does not support operation 'rerank'.",
    });

    // 3. 502 panic response uses the protocol-native envelope with provider_specific_fields.
    const panicApp = mountRerankApp(env, protocol, [createMockRerankRegistration(() => {
      throw new Error('rerank crashed');
    })], bg);
    const panicRes = await panicApp.request('http://localhost/rerank', { method: 'POST', body: validBody });
    expect(panicRes.status).toBe(502);
    const panicBody = await panicRes.json() as Record<string, unknown>;
    expect(panicBody).toMatchObject({
      [messageField]: 'rerank crashed',
      provider_specific_fields: {
        type: 'internal_error',
        name: 'Error',
        stack: expect.any(String),
      },
    });
    expect('error' in panicBody).toBe(false);

    await Promise.all(bg);
  });
});

import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../src/data-plane/hosts/http.ts';
import {
  cohereV1RerankEntry,
  cohereV2RerankEntry,
  jinaV1RerankEntry,
  voyageV1RerankEntry,
} from '../../../../src/data-plane/pipelines/rerank/index.ts';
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
  withUpstreamHandlers,
} from '../common/test-fixtures.ts';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import type {
  ModelPricing,
  RerankSourceProtocol,
  RerankTarget,
} from '@floway-dev/protocols/common';
import { parseRerankResponse } from '@floway-dev/protocols/rerank';
import {
  operationOk,
  rawError,
  requireRerankTarget,
  transportError,
  UpstreamContractError,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const RERANK_ENTRIES = {
  'cohere-v1': cohereV1RerankEntry,
  'cohere-v2': cohereV2RerankEntry,
  'jina-v1': jinaV1RerankEntry,
  'voyage-v1': voyageV1RerankEntry,
} as const;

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

const mountRerankApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  sourceProtocol: RerankSourceProtocol,
  bg: Promise<unknown>[],
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const rerank = RERANK_ENTRIES[sourceProtocol];
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    c.set('clientSettings', env.services.auth.clientSettings);
    await next();
  });
  app.post('/rerank', c => servePipelineHttp(c, rerank));
  return app;
};

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('pipelines/rerank', () => {
  it('passes same-protocol canonical.raw verbatim and bills token usage', async () => {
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

    const app = mountRerankApp(env, 'jina-v1', bg);
    const res = await withUpstreamHandlers({
      custom: {
        rerank: async ({ model }) => {
          const target = requireRerankTarget(model);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseRerankResponse(target.protocol, payload),
            ),
          };
        },
      },
    }, () => app.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({ model: 'public-reranker', query: 'q', documents: ['one'] }),
    }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(rawBody);
    await Promise.all(bg);

    const [usage] = await env.repo.usage.listAll();
    expect(usage!.metrics).toEqual([{ metric: 'input_tokens', quantity: '18', unitPrice: '0.0000005' }]);
  });

  it('halts failover on malformed 2xx decode UpstreamContractError, records 0 usage + errorsNoOutput, and preserves filtered upstream headers', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedRerankModel(env, { protocol: 'jina-v1' }, { upstreamId: 'up_bad', sortOrder: 1 });
    await seedRerankModel(env, { protocol: 'jina-v1' }, { upstreamId: 'up_good', sortOrder: 2 });

    const triedUpstreams: string[] = [];
    const app = mountRerankApp(env, 'jina-v1', bg);
    const res = await withUpstreamHandlers({
      custom: {
        rerank: async ({ upstream, model }) => {
          triedUpstreams.push(upstream.id);
          if (upstream.id === 'up_bad') {
            const head = {
              status: 200,
              headers: [
                ['content-type', 'text/plain'],
                ['x-upstream-trace', 'bad-2xx'],
                ['set-cookie', 'secret=drop'],
              ] as const,
            };
            return {
              'outbound.http.dialStartedAt': performance.now(),
              response: transportError(
                new UpstreamContractError('Rerank response body must be valid JSON', {
                  status: 200,
                  contentType: 'text/plain',
                  bodySnippet: 'bad',
                  headers: head.headers,
                }),
                head,
              ),
            };
          }
          const target = requireRerankTarget(model);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseRerankResponse(target.protocol, {
                model: 'raw-reranker',
                object: 'list',
                usage: { total_tokens: 9 },
                results: [{ index: 0, relevance_score: 0.9 }],
              }),
            ),
          };
        },
      },
    }, () => app.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({ model: 'public-reranker', query: 'q', documents: ['one'] }),
    }));

    expect(res.status).toBe(502);
    expect(triedUpstreams).toEqual(['up_bad']);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('x-upstream-trace')).toBe('bad-2xx');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.json()).toMatchObject({
      detail: 'Rerank response body must be valid JSON',
      provider_specific_fields: {
        type: 'internal_error',
        name: 'UpstreamContractError',
        stack: expect.any(String),
      },
    });
    await Promise.all(bg);

    expect(await env.repo.usage.listAll()).toHaveLength(0);
    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]).toMatchObject({
      upstream: 'up_bad',
      operation: 'rerank',
      requests: 1,
      errorsNoOutput: 1,
    });
    expect(env.dumpStubs.stored[0]!.record.meta).toMatchObject({
      status: 502,
      error: { kind: 'failed' },
    });
  });

  it('translates cross-dialect responses, rejects target-incompatible requests in protocol-native envelope, and bills search units + tokens', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedRerankModel(env, { protocol: 'cohere-v2' }, {
      pricing: { entries: [{ rates: { rerank_searches: '0.002' } }] },
    });

    let dispatchCount = 0;
    let seenTarget: RerankTarget | undefined;
    const cohereV1App = mountRerankApp(env, 'cohere-v1', bg);
    const jinaApp = mountRerankApp(env, 'jina-v1', bg);

    await withUpstreamHandlers({
      custom: {
        rerank: async ({ model }) => {
          const target = requireRerankTarget(model);
          dispatchCount += 1;
          seenTarget = target;
          return {
            'outbound.http.dialStartedAt': performance.now(),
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
        },
      },
    }, async () => {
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
    });

    await Promise.all(bg);
    const [usage] = await env.repo.usage.listAll();
    expect(usage!.metrics).toEqual([
      { metric: 'input_tokens', quantity: '20', unitPrice: null },
      { metric: 'rerank_searches', quantity: '3', unitPrice: '0.002' },
    ]);
    const [perf] = await env.repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'rerank', requests: 1, errorsNoOutput: 0 });
  });

  it('halts failover on post-billing cross-dialect render failure, bills candidate 1 once, and returns protocol-native 502 with filtered upstream headers', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedRerankModel(env, { protocol: 'jina-v1' }, { upstreamId: 'up_bad', sortOrder: 1 });
    await seedRerankModel(env, { protocol: 'jina-v1' }, { upstreamId: 'up_good', sortOrder: 2 });

    const triedUpstreams: string[] = [];
    const app = mountRerankApp(env, 'voyage-v1', bg);
    const res = await withUpstreamHandlers({
      custom: {
        rerank: async ({ upstream, model }) => {
          const target = requireRerankTarget(model);
          triedUpstreams.push(upstream.id);
          if (upstream.id === 'up_bad') {
            return {
              'outbound.http.dialStartedAt': performance.now(),
              response: operationOk(
                {
                  status: 200,
                  headers: [
                    ['content-type', 'application/json'],
                    ['x-upstream-id', 'jina-bad-index'],
                    ['set-cookie', 'secret=drop'],
                  ],
                },
                parseRerankResponse(target.protocol, {
                  model: 'raw-reranker',
                  object: 'list',
                  usage: { total_tokens: 7 },
                  // Index 5 is valid structurally in canonical response, but outside the 1-document request array.
                  results: [{ index: 5, relevance_score: 0.9 }],
                }),
              ),
            };
          }
          return {
            'outbound.http.dialStartedAt': performance.now(),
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
        },
      },
    }, () => app.request('http://localhost/rerank', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-reranker',
        query: 'q',
        documents: ['only-one'],
        return_documents: true,
      }),
    }));

    expect(res.status).toBe(502);
    expect(triedUpstreams).toEqual(['up_bad']);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('x-upstream-id')).toBe('jina-bad-index');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.json()).toMatchObject({
      detail: expect.stringContaining('index 5 is outside the request documents array'),
      provider_specific_fields: {
        type: 'internal_error',
        name: 'UpstreamContractError',
        stack: expect.any(String),
        cause: expect.objectContaining({
          name: 'Error',
          message: expect.stringContaining('index 5 is outside the request documents array'),
        }),
      },
    });

    await Promise.all(bg);

    // Target metering sits below translate-response: Candidate 1 is billed once and Candidate 2 is never called/billed.
    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({
      upstream: 'up_bad',
      requests: 1,
      metrics: [{ metric: 'input_tokens', quantity: '7', unitPrice: null }],
    });

    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]).toMatchObject({
      upstream: 'up_bad',
      operation: 'rerank',
      requests: 1,
      errorsNoOutput: 0,
    });

    expect(env.dumpStubs.stored).toHaveLength(1);
    expect(env.dumpStubs.stored[0]!.record.meta).toMatchObject({
      status: 502,
      model: 'public-reranker',
      error: { kind: 'failed' },
    });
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
    const app = mountRerankApp(env, protocol, bg);

    // 1. 400 parse error + 404 missing model + 400 unsupported model + 503 non-JSON wrap.
    await withUpstreamHandlers({
      custom: {
        rerank: async () => ({
          'outbound.http.dialStartedAt': performance.now(),
          response: rawError(
            { status: 503, headers: [['content-type', 'text/plain']] },
            { kind: 'text', text: 'upstream plain error' },
          ),
        }),
      },
    }, async () => {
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
    });

    // 2. 400 unsupported upstream when upstream kind omits `rerank` handler.
    const unsupportedUpstreamRes = await withUpstreamHandlers(
      { custom: {} },
      () => app.request('http://localhost/rerank', { method: 'POST', body: validBody }),
    );
    expect(unsupportedUpstreamRes.status).toBe(400);
    expect(await unsupportedUpstreamRes.json()).toEqual({
      [messageField]: "Upstream kind 'custom' does not support operation 'rerank'.",
    });

    // 3. Local panic response returns HTTP 500 using the protocol-native envelope with provider_specific_fields.
    const panicRes = await withUpstreamHandlers({
      custom: {
        rerank: async () => {
          throw new Error('rerank crashed');
        },
      },
    }, () => app.request('http://localhost/rerank', { method: 'POST', body: validBody }));
    expect(panicRes.status).toBe(500);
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

import { expect, test } from 'vitest';

import { gatewayFactsFor } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createRerankHttpPipeline } from '../../../../../src/data-plane/pipelines/rerank/rerank/http.ts';
import { createEncodeRerankStage } from '../../../../../src/data-plane/pipelines/rerank/rerank/stages/encode.ts';
import { normalizeRerankResponse } from '../../../../../src/data-plane/pipelines/rerank/rerank/stages/normalize-response.ts';
import { createParseRerankStage } from '../../../../../src/data-plane/pipelines/rerank/rerank/stages/parse.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import type { CanonicalRerankRequest } from '@floway-dev/protocols/rerank';
import { assertResponseCanary, createResponseCanary, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const seedRerankUpstream = async (
  upstreams: UpstreamRepo,
  id: string,
  sortOrder: number,
  modelId: string,
  protocol: RerankSourceProtocol,
): Promise<void> => {
  await upstreams.insert({
    upstream: buildCustomUpstreamRecord({ id, sortOrder }),
    modelsWrite: {
      models: [{
        source: 'manual',
        model: {
          id: modelId,
          upstreamModelId: `${modelId}-raw`,
          kind: 'rerank',
          limits: {},
          endpoints: { rerank: {} },
          rerankTarget: { protocol, path: '/v1/rerank' },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          enabledFlags: new Set(),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const makeRerankPlugin = (
  handler: (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: UpstreamPayload<'rerank'>;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'rerank'>;
    readonly usageModelKey?: string;
  }>,
): UpstreamPlugin => {
  const space = upstreamFactsFor<'rerank'>();
  const stage = space.defineStage({
    name: 'mock.custom.rerank',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'rerank'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'rerank'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute(facts) {
      return await handler(facts);
    },
  });

  const pipeline = space.compose('mock.custom.rerank.pipeline', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'rerank'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'rerank'>>(),
      usageModelKey: optional<string>(),
    },
    stages: [],
    ending: stage,
  });

  return {
    kind: 'custom',
    defaultFlags: emptyFlagDefaults,
    getModels: async () => [],
    runScheduledTask: async () => {},
    pipelines: { rerank: pipeline },
  };
};

test('rerank supports all 4 static dialect pipelines, same-dialect passthrough, cross-dialect rendering, and usageModelKey billing', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedRerankUpstream(repo.upstreams, 'up_cohere2', 1, 'rerank-cohere2', 'cohere-v2');
  await seedRerankUpstream(repo.upstreams, 'up_jina', 2, 'rerank-jina', 'jina-v1');
  await seedRerankUpstream(repo.upstreams, 'up_voyage', 3, 'rerank-voyage', 'voyage-v1');

  const plugin = makeRerankPlugin(async ({ model }) => {
    if (model.rerankTarget?.protocol === 'cohere-v2') {
      return {
        http: httpHead(200, [['content-type', 'application/json']]),
        outcome: {
          kind: 'result',
          result: encoder.encode(JSON.stringify({
            id: 'rr_1',
            results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }],
            meta: { billed_units: { search_units: 1 } },
          })),
        },
        usageModelKey: 'cohere-billed-key',
      };
    }
    if (model.rerankTarget?.protocol === 'jina-v1') {
      return {
        http: httpHead(200, [['content-type', 'application/json']]),
        outcome: {
          kind: 'result',
          result: encoder.encode(JSON.stringify({
            object: 'list',
            model: 'jina-reranker',
            results: [{ index: 0, relevance_score: 0.8 }],
            usage: { total_tokens: 77 },
          })),
        },
        usageModelKey: 'jina-billed-key',
      };
    }
    return {
      http: httpHead(200, [['content-type', 'application/json']]),
      outcome: {
        kind: 'result',
        result: encoder.encode(JSON.stringify({
          object: 'list',
          model: 'voyage-reranker',
          data: [{ index: 0, relevance_score: 0.95 }],
          usage: { total_tokens: 55 },
        })),
      },
      usageModelKey: 'voyage-billed-key',
    };
  });

  // 1. Same-dialect cohere-v2 passthrough preserves raw bytes & records usageModelKey
  const cohereV2Entry = asEntry(createRerankHttpPipeline([plugin], 'cohere-v2'));
  const h1 = createTestHost();
  const c1 = h1.host.run(cohereV2Entry, {
    'http.url': 'https://gateway.test/v2/rerank',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({ model: 'rerank-cohere2', query: 'q', documents: ['a', 'b'] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const a1 = await c1;
  expect(a1.http?.status).toBe(200);
  expect(JSON.parse(decoder.decode(a1.http!.body as Uint8Array))).toMatchObject({ id: 'rr_1' });
  await h1.host.read(a1.usage!);
  h1.host.discard(c1);
  h1.host.close();
  await h1.flushBackground();
  expect(h1.errors).toEqual([]);

  // 2. Cross-dialect: cohere-v1 ingress -> jina-v1 upstream renders cohere-v1 response
  const cohereV1Entry = asEntry(createRerankHttpPipeline([plugin], 'cohere-v1'));
  const h2 = createTestHost();
  const c2 = h2.host.run(cohereV1Entry, {
    'http.url': 'https://gateway.test/v1/rerank',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({ model: 'rerank-jina', query: 'q', documents: ['doc0'] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const a2 = await c2;
  expect(a2.http?.status).toBe(200);
  const body2 = JSON.parse(decoder.decode(a2.http!.body as Uint8Array)) as Record<string, unknown>;
  expect(body2.results).toEqual([{ index: 0, relevance_score: 0.8 }]);
  await h2.host.read(a2.usage!);
  h2.host.discard(c2);
  h2.host.close();
  await h2.flushBackground();
  expect(h2.errors).toEqual([]);

  // 3. Cross-dialect: voyage-v1 ingress -> jina-v1 upstream renders voyage-v1 { object: 'list', data: [...] }
  const voyageEntry = asEntry(createRerankHttpPipeline([plugin], 'voyage-v1'));
  const h3 = createTestHost();
  const c3 = h3.host.run(voyageEntry, {
    'http.url': 'https://gateway.test/v1/rerank',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({ model: 'rerank-jina', query: 'q', documents: ['doc0'] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const a3 = await c3;
  expect(a3.http?.status).toBe(200);
  const body3 = JSON.parse(decoder.decode(a3.http!.body as Uint8Array)) as Record<string, unknown>;
  expect(body3.data).toEqual([{ index: 0, relevance_score: 0.8 }]);
  await h3.host.read(a3.usage!);
  h3.host.discard(c3);
  h3.host.close();
  await h3.flushBackground();
  expect(h3.errors).toEqual([]);

  // 4. Cross-dialect: jina-v1 ingress -> voyage-v1 upstream
  const jinaEntry = asEntry(createRerankHttpPipeline([plugin], 'jina-v1'));
  const h4 = createTestHost();
  const c4 = h4.host.run(jinaEntry, {
    'http.url': 'https://gateway.test/v1/rerank',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({ model: 'rerank-voyage', query: 'q', documents: ['doc0'] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const a4 = await c4;
  expect(a4.http?.status).toBe(200);
  const body4 = JSON.parse(decoder.decode(a4.http!.body as Uint8Array)) as Record<string, unknown>;
  expect(body4.results).toEqual([{ index: 0, relevance_score: 0.95, document: 'doc0' }]);
  await h4.host.read(a4.usage!);
  h4.host.discard(c4);
  h4.host.close();
  await h4.flushBackground();
  expect(h4.errors).toEqual([]);

  const usageRows = await repo.usage.listAll();
  expect(usageRows.map(r => r.modelKey).toSorted()).toEqual(['cohere-billed-key', 'jina-billed-key', 'voyage-billed-key']);
  const cohereUsage = usageRows.find(r => r.modelKey === 'cohere-billed-key')!;
  expect(cohereUsage.metrics).toContainEqual(expect.objectContaining({ metric: 'rerank_searches', quantity: '1' }));
  const jinaUsage = usageRows.find(r => r.modelKey === 'jina-billed-key')!;
  expect(jinaUsage.metrics).toContainEqual(expect.objectContaining({ metric: 'input_tokens', quantity: '154' }));
});

test('rerank fails over on invalid cross-dialect body, stamps dump.error on errors, honors abort-first, and preserves response canary', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });
  await seedRerankUpstream(repo.upstreams, 'up_bad', 1, 'rr-cross', 'jina-v1');
  await seedRerankUpstream(repo.upstreams, 'up_good', 2, 'rr-cross', 'jina-v1');

  const seen: string[] = [];
  const plugin = makeRerankPlugin(async ({ upstream }) => {
    seen.push(upstream.id);
    if (upstream.id === 'up_bad') {
      // Out-of-bounds index triggers cross-dialect validation failure -> failover
      return {
        http: httpHead(200),
        outcome: {
          kind: 'result',
          result: encoder.encode(JSON.stringify({
            results: [{ index: 99, relevance_score: 0.5 }],
            usage: { total_tokens: 10 },
          })),
        },
      };
    }
    return {
      http: httpHead(200),
      outcome: {
        kind: 'result',
        result: encoder.encode(JSON.stringify({
          object: 'list',
          model: 'jina-good',
          results: [{ index: 0, relevance_score: 0.7 }],
          usage: { total_tokens: 12 },
        })),
      },
    };
  });

  const entry = asEntry(createRerankHttpPipeline([plugin], 'cohere-v1'));
  const { services } = createTestGatewayServices({ repo, apiKey });
  const hFailover = createTestHost();
  const cFailover = hFailover.host.run(entry, {
    'http.url': 'https://gateway.test/v1/rerank',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'rr-cross', query: 'q', documents: ['only-one'] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aFailover = await cFailover;
  expect(seen).toEqual(['up_bad', 'up_good']);
  expect(aFailover.http?.status).toBe(200);
  await hFailover.host.read(aFailover.usage!);
  hFailover.host.discard(cFailover);
  hFailover.host.close();
  await hFailover.flushBackground();
  expect(hFailover.errors).toEqual([]);
  const failoverUsage = await repo.usage.listAll();
  expect(failoverUsage.map(row => ({ upstream: row.upstream, metrics: row.metrics }))).toEqual([
    { upstream: 'up_bad', metrics: [{ metric: 'input_tokens', quantity: '10', unitPrice: null }] },
    { upstream: 'up_good', metrics: [{ metric: 'input_tokens', quantity: '12', unitPrice: null }] },
  ]);

  // Missing model stamps dump.error('gateway')
  const dumpTasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/rerank', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { dumpTasks.push(p); },
    true,
    undefined,
    repo,
  );
  const { services: dumpServices } = createTestGatewayServices({ repo, apiKey, dump });
  const hErr = createTestHost();
  const cErr = hErr.host.run(entry, {
    'http.url': 'https://gateway.test/v1/rerank',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'missing-rerank', query: 'q', documents: ['a'] })),
    'serve.startedAt': Date.now(),
  }, { services: dumpServices });
  const aErr = await cErr;
  expect(aErr.http?.status).toBe(404);
  hErr.host.discard(cErr);
  hErr.host.close();
  await hErr.flushBackground();
  expect(hErr.errors).toEqual([]);
  dump.finalize(404, []);
  await Promise.all(dumpTasks);
  expect(stubs.stored.at(-1)!.record.meta.error).toEqual({ kind: 'gateway' });

  // In-flight abort honors abort-first: returns 499 and does not fail over to second candidate
  const abortedSeen: string[] = [];
  const hAbort = createTestHost();
  const abortPlugin = makeRerankPlugin(async ({ upstream }) => {
    abortedSeen.push(upstream.id);
    hAbort.controller.abort(new Error('client disconnected during rerank'));
    return {
      http: httpHead(503),
      outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'aborted' } } },
    };
  });
  const cAbort = hAbort.host.run(asEntry(createRerankHttpPipeline([abortPlugin], 'cohere-v1')), {
    'http.url': 'https://gateway.test/v1/rerank',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'rr-cross', query: 'q', documents: ['only-one'] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aAbort = await cAbort;
  expect(abortedSeen).toEqual(['up_bad']);
  expect(aAbort.http?.status).toBe(499);
  expect(await hAbort.host.read(aAbort.usage!)).toEqual({ kind: 'local' });
  hAbort.host.discard(cAbort);
  hAbort.host.close();
  await hAbort.flushBackground();
  expect(hAbort.errors).toEqual([]);

  // Same-dialect malformed 200 JSON passes raw bytes through cleanly with request-only usage
  const malformedSamePlugin = makeRerankPlugin(async () => ({
    http: httpHead(200, [['content-type', 'application/json']]),
    outcome: { kind: 'result', result: encoder.encode('{not-json') },
  }));
  const hMalformed = createTestHost();
  const cMalformed = hMalformed.host.run(asEntry(createRerankHttpPipeline([malformedSamePlugin], 'jina-v1')), {
    'http.url': 'https://gateway.test/v1/rerank',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'rr-cross', query: 'q', documents: ['only-one'] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aMalformed = await cMalformed;
  expect(aMalformed.http?.status).toBe(200);
  expect(decoder.decode(aMalformed.http!.body as Uint8Array)).toBe('{not-json');
  const obsMalformed = await hMalformed.host.read(aMalformed.usage!);
  expect(obsMalformed).toMatchObject({ kind: 'observed', usage: [{ quantities: {}, pricingFacts: {}, reported: false }] });
  hMalformed.host.discard(cMalformed);
  hMalformed.host.close();
  await hMalformed.flushBackground();
  expect(hMalformed.errors).toEqual([]);

  // Response canary across parse -> encode -> normalizeRerankResponse
  const canary = createResponseCanary(gatewayFactsFor<'rerank'>());
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { model: required<UpstreamModelSnapshot>(), payload: required<CanonicalRerankRequest>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'rerank'>>(),
      },
    },
    async execute() {
      return {
        http: httpHead(200),
        outcome: { kind: 'result', result: encoder.encode(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] })) },
      };
    },
  });
  const canaryPipeline = canary.space.compose('test.rerank.canary', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [
      createParseRerankStage('cohere-v1'),
      createEncodeRerankStage('cohere-v1'),
      normalizeRerankResponse,
      canary.inject,
    ],
    ending: terminal,
  });
  const hCanary = createTestHost();
  const cCanary = hCanary.host.run(asEntry(canaryPipeline), {
    'http.url': 'https://gateway.test/v1/rerank',
    'http.method': 'POST',
    'http.body': encoder.encode(JSON.stringify({ model: 'rr', query: 'q', documents: ['a'] })),
    'serve.startedAt': Date.now(),
    model: stubUpstreamModelSnapshot({
      id: 'rr',
      upstreamModelId: 'rr',
      kind: 'rerank',
      rerankTarget: { protocol: 'cohere-v1', path: '/v1/rerank' },
    }),
  }, { services });
  const rCanary = await cCanary;
  expect(rCanary.http?.status).toBe(200);
  assertResponseCanary(rCanary, canary.token);
  hCanary.host.discard(cCanary);
  hCanary.host.close();
  await hCanary.flushBackground();
  expect(hCanary.errors).toEqual([]);
});

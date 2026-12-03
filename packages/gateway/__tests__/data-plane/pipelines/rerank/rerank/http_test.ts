import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import { createRerankHttpPipeline } from '../../../../../src/data-plane/pipelines/rerank/rerank/http.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { RerankProtocol, RerankSourceProtocol } from '@floway-dev/protocols/common';
import {
  createTestHostScope,
  stubUpstreamModel,
} from '@floway-dev/test-utils';
import {
  OPTIONAL_FLAG_IDS,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type FlagDefaults,
  type UpstreamKind,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamRequestEntry,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const emptyDefaultFlags = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const makeUpstreamRecord = (id: string, kind: UpstreamKind): UpstreamRecord => ({
  id,
  kind,
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: {},
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
});

const adminAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_rerank',
    userId: 1,
    name: 'rerank-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'admin', isAdmin: true },
};

const seedRerankUpstream = async (
  repo: InMemoryRepo,
  id: string,
  kind: UpstreamKind,
  targetProtocol: RerankProtocol,
): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord(id, kind),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: 'rerank-v3',
          upstreamModelId: 'rerank-v3',
          kind: 'rerank',
          endpoints: { rerank: {} },
          rerankTarget: { protocol: targetProtocol },
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const makeRerankPlugin = (
  kind: UpstreamKind,
  handler: (facts: UpstreamRequestEntry<'rerank'>) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'rerank'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'rerank'>();
  const stage = space.defineStage({
    name: `fake:${kind}:rerank`,
    request: { needs: upstreamEntrySlots<'rerank'>() },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'rerank'>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: async facts => handler(facts),
  });
  return {
    kind,
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      rerank: space.compose(`fake:${kind}:rerank`, {
        entry: upstreamEntrySlots<'rerank'>(),
        exit: upstreamExitSlots<'rerank'>(),
        stages: [],
        ending: stage,
      }),
    },
    getModels: async () => [],
  };
};

const makeServices = (repo: InMemoryRepo, plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>): GatewayServices =>
  createGatewayServices({
    auth: adminAuth,
    repo,
    runtimeLocation: 'TEST',
    plugins,
    serverSecret: '00'.repeat(32),
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('rerank HTTP pipelines', () => {
  test('composes all 4 static dialect targets with homogeneous 5-key HTTP entry', () => {
    const plugins = new Map<UpstreamKind, UpstreamPlugin>();
    const dialects: readonly RerankSourceProtocol[] = ['cohere-v1', 'cohere-v2', 'jina-v1', 'voyage-v1'];
    for (const dialect of dialects) {
      expect(() => asEntry(createRerankHttpPipeline(dialect, plugins))).not.toThrow();
    }
  });

  test('cross-dialect rerank decodes upstream bytes ONCE across parse-upstream, compute-usage, and encode', async () => {
    const repo = new InMemoryRepo();
    await seedRerankUpstream(repo, 'up_voyage', 'custom', 'voyage-v1');

    const upstreamBody = JSON.stringify({
      object: 'list',
      model: 'rerank-v3',
      data: [
        { index: 1, relevance_score: 0.91 },
        { index: 0, relevance_score: 0.42 },
      ],
      usage: { total_tokens: 77 },
    });

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeRerankPlugin('custom', () => ({
        http: { status: 200, headers: [['content-type', 'application/json']], body: null, startedAt: 10 },
        outcome: { kind: 'result', value: encoder.encode(upstreamBody) },
      }))],
    ]);

    const entry = asEntry(createRerankHttpPipeline('cohere-v1', plugins));
    const { host, settle, errors } = createTestHostScope();

    const requestJson = JSON.stringify({
      model: 'rerank-v3',
      query: 'hello',
      documents: ['doc A', 'doc B'],
      return_documents: true,
    });
    const parseSpy = vi.spyOn(JSON, 'parse');

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/rerank',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(requestJson),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    // 1 JSON.parse for inbound request body + 1 JSON.parse for upstream response bytes (NOT 3!).
    const upstreamParseCalls = parseSpy.mock.calls.filter(([text]) => text === upstreamBody);
    expect(upstreamParseCalls).toHaveLength(1);

    parseSpy.mockRestore();

    expect(answer.http?.status).toBe(200);
    expect(JSON.parse(decoder.decode(answer.http?.body as Uint8Array))).toEqual({
      results: [
        { index: 1, relevance_score: 0.91, document: { text: 'doc B' } },
        { index: 0, relevance_score: 0.42, document: { text: 'doc A' } },
      ],
      meta: { tokens: { input_tokens: 77 } },
    });

    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.measurement?.quantities).toEqual({ input_tokens: '77' });

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('same-dialect rerank forwards raw upstream bytes verbatim and parses JSON once for usage', async () => {
    const repo = new InMemoryRepo();
    await seedRerankUpstream(repo, 'up_cohere', 'custom', 'cohere-v1');

    // Keep irregular whitespace to prove raw bytes are forwarded untouched.
    const rawUpstream = '{  "id":"rk_1", "results":[{"index":0,"relevance_score":0.8}], "meta":{"billed_units":{"search_units":2}} }';
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeRerankPlugin('custom', () => ({
        http: { status: 200, headers: [['content-type', 'application/json']], body: null, startedAt: 10 },
        outcome: { kind: 'result', value: encoder.encode(rawUpstream) },
      }))],
    ]);

    const entry = asEntry(createRerankHttpPipeline('cohere-v1', plugins));
    const { host, settle, errors } = createTestHostScope();
    const parseSpy = vi.spyOn(JSON, 'parse');

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/rerank',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'rerank-v3', query: 'q', documents: ['a'] })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    const upstreamParseCalls = parseSpy.mock.calls.filter(([text]) => text === rawUpstream);
    expect(upstreamParseCalls).toHaveLength(1);
    expect(decoder.decode(answer.http?.body as Uint8Array)).toBe(rawUpstream);

    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries[0]?.measurement?.quantities).toEqual({ rerank_searches: '2' });

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('cross-dialect parse failure becomes an upstream 502 error outcome inside egress and triggers failover', async () => {
    const repo = new InMemoryRepo();
    await seedRerankUpstream(repo, 'up_bad', 'custom', 'voyage-v1');
    await seedRerankUpstream(repo, 'up_good', 'azure', 'jina-v1');

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeRerankPlugin('custom', () => ({
        http: { status: 200, headers: [['content-type', 'application/json']], body: null, startedAt: 10 },
        // Out-of-bounds index when return_documents=true triggers cross-dialect parse failure.
        outcome: {
          kind: 'result',
          value: encoder.encode(JSON.stringify({
            object: 'list',
            model: 'rerank-v3',
            data: [{ index: 99, relevance_score: 0.9 }],
          })),
        },
      }))],
      ['azure', makeRerankPlugin('azure', () => ({
        http: { status: 200, headers: [['content-type', 'application/json']], body: null, startedAt: 20 },
        outcome: {
          kind: 'result',
          value: encoder.encode(JSON.stringify({
            object: 'list',
            model: 'rerank-v3',
            results: [{ index: 0, relevance_score: 0.75 }],
            usage: { total_tokens: 12 },
          })),
        },
      }))],
    ]);

    const entry = asEntry(createRerankHttpPipeline('cohere-v1', plugins));
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/rerank',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'rerank-v3',
        query: 'q',
        documents: ['only doc'],
        return_documents: true,
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    expect(answer.selectedCandidate?.upstream.id).toBe('up_good');

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    const perf = await repo.performance.listAll();
    expect(perf.find(row => row.upstream === 'up_bad')?.errorsNoOutput).toBe(1);
    expect(perf.find(row => row.upstream === 'up_good')?.neutral).toBe(1);
  });

  test('filters out incompatible targets and returns 400 with incompatibility reasons', async () => {
    const repo = new InMemoryRepo();
    await seedRerankUpstream(repo, 'up_voyage', 'custom', 'voyage-v1');
    const plugins = new Map<UpstreamKind, UpstreamPlugin>();
    const entry = asEntry(createRerankHttpPipeline('cohere-v1', plugins));
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/rerank',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'rerank-v3',
        query: 'q',
        documents: [{ title: 'hello' }],
        rank_fields: ['title'],
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(400);
    expect(JSON.parse(decoder.decode(answer.http?.body as Uint8Array)).error.message).toContain(
      'rank_fields and max_chunks_per_doc require a Cohere v1 target',
    );

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });
});

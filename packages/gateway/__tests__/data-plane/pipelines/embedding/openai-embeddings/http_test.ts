import { describe, expect, test } from 'vitest';

import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import { createOpenAIEmbeddingsHttpPipeline } from '../../../../../src/data-plane/pipelines/embedding/openai-embeddings/http.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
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
  type UpstreamModel,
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
    id: 'key_emb',
    userId: 1,
    name: 'emb-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'admin', isAdmin: true },
};

const seedUpstream = async (
  repo: InMemoryRepo,
  id: string,
  kind: UpstreamKind,
  models: readonly UpstreamModel[],
): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord(id, kind),
    modelsWrite: {
      models: models.map(model => ({ source: 'auto' as const, model })),
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const makeEmbeddingsPlugin = (
  kind: UpstreamKind,
  handler: (facts: UpstreamRequestEntry<'openaiEmbeddings'>) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiEmbeddings'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'openaiEmbeddings'>();
  const stage = space.defineStage({
    name: `fake:${kind}:embeddings`,
    request: { needs: upstreamEntrySlots<'openaiEmbeddings'>() },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: async facts => handler(facts),
  });
  return {
    kind,
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      openaiEmbeddings: space.compose(`fake:${kind}:openaiEmbeddings`, {
        entry: upstreamEntrySlots<'openaiEmbeddings'>(),
        exit: upstreamExitSlots<'openaiEmbeddings'>(),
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

describe('openaiEmbeddings HTTP pipeline', () => {
  test('validates JSON request body and returns 400 before routing', async () => {
    const repo = new InMemoryRepo();
    const plugins = new Map<UpstreamKind, UpstreamPlugin>();
    const entry = asEntry(createOpenAIEmbeddingsHttpPipeline(plugins));
    const { host, settle, errors } = createTestHostScope();

    const badJsonCall = host.run(entry, {
      'http.url': 'https://gateway.local/v1/embeddings',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode('{invalid'),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const badJson = await badJsonCall;
    expect(badJson.http?.status).toBe(400);
    expect(JSON.parse(decoder.decode(badJson.http?.body as Uint8Array))).toEqual({
      error: { message: 'OpenAI Embeddings request body must be valid JSON.', type: 'api_error' },
    });
    host.discard(badJsonCall);

    const missingModelCall = host.run(entry, {
      'http.url': 'https://gateway.local/v1/embeddings',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ input: 'hello' })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const missingModel = await missingModelCall;
    expect(missingModel.http?.status).toBe(400);
    expect(JSON.parse(decoder.decode(missingModel.http?.body as Uint8Array))).toEqual({
      error: { message: 'OpenAI Embeddings request body must include a model string.', type: 'api_error' },
    });
    host.discard(missingModelCall);

    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('executes embeddings, meters usage with usageModelKey override, records performance, and supports failover', async () => {
    const repo = new InMemoryRepo();
    await seedUpstream(repo, 'up_1', 'custom', [
      stubUpstreamModel({
        id: 'text-embedding-3-small',
        upstreamModelId: 'text-embedding-3-small',
        kind: 'embedding',
        endpoints: { openaiEmbeddings: {} },
      }),
    ]);
    await seedUpstream(repo, 'up_2', 'azure', [
      stubUpstreamModel({
        id: 'text-embedding-3-small',
        upstreamModelId: 'emb-deploy',
        kind: 'embedding',
        endpoints: { openaiEmbeddings: {} },
      }),
    ]);

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeEmbeddingsPlugin('custom', () => ({
        http: { status: 500, headers: [], body: null, startedAt: 10 },
        outcome: { kind: 'error', error: { source: 'upstream', status: 500, body: 'backend down' } },
      }))],
      ['azure', makeEmbeddingsPlugin('azure', () => ({
        http: { status: 200, headers: [['x-request-id', 'req_emb']], body: null, startedAt: 20 },
        outcome: {
          kind: 'result',
          value: {
            object: 'list',
            data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
            usage: { prompt_tokens: 18, total_tokens: 18 },
          },
        },
        usageModelKey: 'emb-billed-key',
      }))],
    ]);

    const entry = asEntry(createOpenAIEmbeddingsHttpPipeline(plugins));
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/embeddings',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'text-embedding-3-small', input: 'hello' })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    expect(answer.http?.headers).toContainEqual(['x-request-id', 'req_emb']);
    expect(JSON.parse(decoder.decode(answer.http?.body as Uint8Array))).toMatchObject({
      object: 'list',
      usage: { prompt_tokens: 18, total_tokens: 18 },
    });
    expect(answer.selectedCandidate?.upstream.id).toBe('up_2');

    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.modelIdentity.modelKey).toBe('emb-billed-key');
    expect(usageEntries[0]?.billableUsage?.input).toBe(18);

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    const storedUsage = await repo.usage.listAll();
    expect(storedUsage).toHaveLength(1);
    expect(storedUsage[0]).toMatchObject({
      keyId: 'key_emb',
      upstream: 'up_2',
      modelKey: 'emb-billed-key',
      requests: 1,
    });

    const perf = await repo.performance.listAll();
    expect(perf).toHaveLength(2);
    expect(perf.find(row => row.upstream === 'up_1')?.errorsNoOutput).toBe(1);
    expect(perf.find(row => row.upstream === 'up_2')?.neutral).toBe(1);
  });

  test('returns 404 for unknown models and 400 for models without openaiEmbeddings capability', async () => {
    const repo = new InMemoryRepo();
    await seedUpstream(repo, 'up_1', 'custom', [
      stubUpstreamModel({
        id: 'chat-only',
        upstreamModelId: 'chat-only',
        kind: 'chat',
        endpoints: { openaiChatCompletions: {} },
      }),
    ]);
    const plugins = new Map<UpstreamKind, UpstreamPlugin>();
    const entry = asEntry(createOpenAIEmbeddingsHttpPipeline(plugins));
    const { host, settle, errors } = createTestHostScope();

    const missingCall = host.run(entry, {
      'http.url': 'https://gateway.local/v1/embeddings',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'does-not-exist', input: 'hi' })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const missing = await missingCall;
    expect(missing.http?.status).toBe(404);
    host.discard(missingCall);

    const unsupportedCall = host.run(entry, {
      'http.url': 'https://gateway.local/v1/embeddings',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'chat-only', input: 'hi' })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const unsupported = await unsupportedCall;
    expect(unsupported.http?.status).toBe(400);
    expect(JSON.parse(decoder.decode(unsupported.http?.body as Uint8Array))).toEqual({
      error: {
        type: 'api_error',
        message: 'Model chat-only does not support the /embeddings endpoint.',
      },
    });
    host.discard(unsupportedCall);

    host.close();
    await settle();
    expect(errors).toEqual([]);
  });
});

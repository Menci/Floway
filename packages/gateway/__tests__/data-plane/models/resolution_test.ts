import { describe, expect, it } from 'vitest';

import { enumerateModelCandidates } from '../../../src/data-plane/models/resolution.ts';
import type { User } from '../../../src/repo/types.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import type { UpstreamModel, UpstreamRecord } from '@floway-dev/upstream';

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

const insertWithModels = async (repo: InMemoryRepo, upstream: UpstreamRecord, models: readonly UpstreamModel[]) => {
  await repo.upstreams.insert({
    upstream,
    modelsWrite: {
      models: models.map(model => ({ model, source: 'auto' as const })),
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const adminUser: User = {
  id: 1,
  username: 'admin',
  passwordHash: null,
  isAdmin: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
};

const makeModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'gpt-4o',
  upstreamModelId: 'gpt-4o',
  limits: {},
  kind: 'chat',
  endpoints: { openaiChatCompletions: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  enabledFlags: [],
  ...overrides,
});

describe('enumerateModelCandidates', () => {
  it('returns immutable UpstreamSnapshot candidates with readonly FlagId[] and no fetcher side effects', async () => {
    const repo = new InMemoryRepo();
    const up = buildCustomUpstreamRecord({
      id: 'up-a',
      name: 'Alpha',
      proxyFallbackList: [{ id: 'direct_fetch' }],
      modelPrefix: { prefix: 'alpha/', addressable: ['unprefixed', 'prefixed'], listed: ['unprefixed', 'prefixed'] },
    });
    await insertWithModels(repo, up, [
      makeModel({ id: 'gpt-4o', enabledFlags: ['rewrite-all-system-to-user'] }),
    ]);

    const bare = await enumerateModelCandidates({
      subject: adminUser,
      upstreamIds: null,
      randomizeUpstreams: false,
      model: 'gpt-4o',
      kind: 'chat',
      repo,
    });
    expect(bare.sawModel).toBe(true);
    expect(bare.candidates).toHaveLength(1);
    expect(bare.candidates[0]!.upstream).toEqual({
      id: 'up-a',
      kind: 'custom',
      name: 'Alpha',
      enabled: true,
      usageRefreshIntervalMinutes: up.usageRefreshIntervalMinutes,
      config: up.config,
      proxyFallbackList: [{ id: 'direct_fetch' }],
    });
    expect(bare.candidates[0]!.model.enabledFlags).toEqual(['rewrite-all-system-to-user']);

    const prefixed = await enumerateModelCandidates({
      subject: adminUser,
      upstreamIds: null,
      randomizeUpstreams: false,
      model: 'alpha/gpt-4o',
      kind: 'chat',
      repo,
    });
    expect(prefixed.sawModel).toBe(true);
    expect(prefixed.candidates).toHaveLength(1);
    expect(prefixed.candidates[0]!.upstream.id).toBe('up-a');
  });

  it('distinguishes sawModel=true (wrong kind) from sawModel=false (unknown model) and resolves aliases with rules', async () => {
    const repo = new InMemoryRepo();
    await insertWithModels(repo, buildCustomUpstreamRecord({ id: 'up-1', sortOrder: 0 }), [
      makeModel({ id: 'embed-only', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }),
      makeModel({ id: 'chat-a', kind: 'chat', endpoints: { openaiChatCompletions: {} } }),
    ]);
    await insertWithModels(repo, buildCustomUpstreamRecord({ id: 'up-2', sortOrder: 1 }), [
      makeModel({ id: 'chat-b', kind: 'chat', endpoints: { openaiResponses: {} } }),
    ]);
    await repo.modelAliases.insert({
      id: 'alias-1',
      name: 'smart',
      kind: 'chat',
      selection: 'first-available',
      displayName: null,
      visibleInModelsList: true,
      targets: [
        { target_model_id: 'chat-a', rules: { reasoning: { effort: 'high' } } },
        { target_model_id: 'chat-b', rules: { reasoning: { effort: 'low' } } },
      ],
      announcedMetadata: null,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const wrongKind = await enumerateModelCandidates({
      subject: adminUser,
      upstreamIds: null,
      randomizeUpstreams: false,
      model: 'embed-only',
      kind: 'chat',
      repo,
    });
    expect(wrongKind).toEqual({ candidates: [], sawModel: true });

    const missing = await enumerateModelCandidates({
      subject: adminUser,
      upstreamIds: null,
      randomizeUpstreams: false,
      model: 'does-not-exist',
      kind: 'chat',
      repo,
    });
    expect(missing).toEqual({ candidates: [], sawModel: false });

    const aliased = await enumerateModelCandidates({
      subject: adminUser,
      upstreamIds: null,
      randomizeUpstreams: false,
      model: 'smart',
      kind: 'chat',
      repo,
    });
    expect(aliased.sawModel).toBe(true);
    expect(aliased.candidates.map(c => ({ upstream: c.upstream.id, model: c.model.id, rules: c.rules }))).toEqual([
      { upstream: 'up-1', model: 'chat-a', rules: { reasoning: { effort: 'high' } } },
      { upstream: 'up-2', model: 'chat-b', rules: { reasoning: { effort: 'low' } } },
    ]);
  });
});

import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Repo } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';
import { saveUpstreamForTest } from './upstreams.ts';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';
import type { UpstreamRecord } from '@floway-dev/upstream-shared';

const record: UpstreamRecord = {
  id: 'up_refresh',
  kind: 'custom',
  name: 'Refresh',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  config: { tenant: 'current' },
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

const factories: [string, () => Promise<Repo>][] = [
  ['memory', async () => new InMemoryRepo()],
  ['SQL', async () => new SqlRepo(await createSqliteTestDb())],
];

describe.each(factories)('%s models refresh persistence', (_name, createRepo) => {
  test('listEnabledModelsCacheRows returns only enabled rows in sort order with cache state', async () => {
    const repo = (await createRepo()).upstreams;
    await saveUpstreamForTest(repo, { ...record, id: 'up_second', sortOrder: 2 });
    await saveUpstreamForTest(repo, { ...record, id: 'up_first', sortOrder: 1 });
    await saveUpstreamForTest(repo, { ...record, id: 'up_disabled', enabled: false, sortOrder: 0 });
    const first = (await repo.getById('up_first'))!;
    await repo.recordModelsRefreshFailure({ id: 'up_first', version: first.version, error: { message: 'boom', at: 1_000 } });
    await repo.recordModelsRefreshFailure({ id: 'up_first', version: first.version, error: { message: 'boom again', at: 2_000 } });

    const rows = await repo.listEnabledModelsCacheRows();
    expect(rows.map(row => row.id)).toEqual(['up_first', 'up_second']);
    expect(rows[0]!.modelsCache.lastError).toEqual({ message: 'boom again', at: 2_000, failureCount: 2 });
    expect(rows[1]!.modelsCache).toEqual({ revision: null, fetchedAt: null, lastError: null });
  });

  test('success publishes the catalog and clears failure backoff', async () => {
    const fullRepo = await createRepo();
    const repo = fullRepo.upstreams;
    await saveUpstreamForTest(repo, record);
    const initial = (await repo.getById(record.id))!;
    const now = 1_800_000_000_000;
    await repo.recordModelsRefreshFailure({ id: record.id, version: initial.version, error: { message: 'failure', at: now } });

    const publishedVersion = await repo.publishModelsRefresh({
      id: record.id,
      version: initial.version,
      revision: 1,
      fetchedAt: now + 1,
      models: [{ source: 'auto', model: stubUpstreamModel({ id: 'm1' }) }],
    });
    expect(publishedVersion).not.toBeNull();
    const refreshed = await repo.getById(record.id);
    if (refreshed === null) throw new Error('refreshed upstream missing');
    expect(refreshed.version).toBe(publishedVersion);
    expect(refreshed.modelsCache).toEqual({ revision: 1, fetchedAt: now + 1, lastError: null });
    expect((await fullRepo.upstreamModels.listByUpstream(record.id)).map(entry => entry.model.id)).toEqual(['m1']);
  });

  test('config changes fence stale success and failure publication', async () => {
    const fullRepo = await createRepo();
    const repo = fullRepo.upstreams;
    await saveUpstreamForTest(repo, record);
    const current = await repo.getById(record.id);
    if (current === null) throw new Error('upstream row missing');
    await repo.replace({
      previous: current,
      upstream: { ...current, config: { tenant: 'next' } },
    });

    await expect(repo.publishModelsRefresh({
      id: record.id,
      version: current.version,
      revision: 1,
      fetchedAt: 1,
      models: [{ source: 'auto', model: stubUpstreamModel({ id: 'stale' }) }],
    })).resolves.toBeNull();
    await expect(repo.recordModelsRefreshFailure({ id: record.id, version: current.version, error: { message: 'old', at: 1 } }))
      .resolves.toBe(false);
    expect(await fullRepo.upstreamModels.listByUpstream(record.id)).toEqual([]);
  });

  test('transport edits retain models and clear backoff, while metadata edits preserve backoff', async () => {
    const fullRepo = await createRepo();
    const repo = fullRepo.upstreams;
    await saveUpstreamForTest(repo, record);
    const initial = (await repo.getById(record.id))!;
    const publishedVersion = await repo.publishModelsRefresh({
      id: record.id,
      version: initial.version,
      revision: 1,
      fetchedAt: 10,
      models: [{ source: 'auto', model: stubUpstreamModel({ id: 'kept' }) }],
    });
    if (publishedVersion === null) throw new Error('publish failed');
    await repo.recordModelsRefreshFailure({ id: record.id, version: publishedVersion, error: { message: 'failure', at: 20 } });
    const failed = await repo.getById(record.id);
    if (failed === null) throw new Error('failed upstream missing');
    await repo.replace({ previous: failed, upstream: { ...failed, name: 'Metadata' } });
    const renamed = await repo.getById(record.id);
    expect(renamed?.modelsCache.lastError?.failureCount).toBe(1);
    if (renamed === null) throw new Error('renamed upstream missing');
    await repo.replace({
      previous: renamed,
      upstream: { ...renamed, proxyFallbackList: [{ id: 'direct_fetch' }] },
      modelsWrite: { cacheAction: { kind: 'mark-stale' } },
    });
    const transported = await repo.getById(record.id);
    expect(transported?.version).not.toBe(renamed.version);
    expect(transported?.modelsCache).toEqual({ revision: null, fetchedAt: 10, lastError: null });
    expect((await fullRepo.upstreamModels.listByUpstream(record.id)).map(entry => entry.model.id)).toEqual(['kept']);
  });

  test('optimistic writes reject stale and duplicate control-plane writers without corrupting child rows', async () => {
    const fullRepo = await createRepo();
    const repo = fullRepo.upstreams;
    await expect(repo.insert({ upstream: record })).resolves.not.toBeNull();
    await expect(repo.insert({
      upstream: { ...record, name: 'Loser' },
      manualModels: [{ upstreamModelId: 'loser', kind: 'generation', endpoints: { openaiChatCompletions: {} } }],
    })).resolves.toBeNull();
    expect(await fullRepo.upstreamModels.listManualModels(record.id)).toEqual([]);
    const current = await repo.getById(record.id);
    if (current === null) throw new Error('upstream row missing');
    await expect(repo.replace({
      previous: current,
      upstream: { ...current, name: 'Winner' },
      manualModels: [{ upstreamModelId: 'winner', kind: 'generation', endpoints: { openaiChatCompletions: {} } }],
    })).resolves.not.toBeNull();
    await expect(repo.replace({
      previous: current,
      upstream: { ...current, name: 'Stale' },
      manualModels: [{ upstreamModelId: 'stale', kind: 'generation', endpoints: { openaiChatCompletions: {} } }],
    })).resolves.toBeNull();
    expect((await fullRepo.upstreamModels.listManualModels(record.id)).map(m => m.upstreamModelId)).toEqual(['winner']);
  });
});

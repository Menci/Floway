import { beforeEach, describe, expect, test } from 'vitest';

import { AUTOMATIC_REFRESH_INTERVAL_MS, MODEL_CATALOG_REVISION } from '../../src/upstreams/models-cache-contract.ts';
import { modelsRefreshRetryAt } from '../../src/upstreams/models-refresh-backoff.ts';
import { listDueModelsRefresh } from '../../src/upstreams/models-refresh.ts';
import { SqlRepo, type Repo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb, InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type { UpstreamRecord } from '@floway-dev/upstream';
import { installMockUpstreamRegistrations } from '@floway-dev/upstream/testing';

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

describe.each(factories)('%s models refresh scheduling', (_name, createRepo) => {
  beforeEach(() => {
    installMockUpstreamRegistrations();
  });

  test('derives exponential retry times from the persisted failure count and filters due list', async () => {
    const repo = await createRepo();
    await saveUpstreamForTest(repo.upstreams, record);
    const initial = (await repo.upstreams.getById(record.id))!;
    let now = 1_800_000_000_000;

    for (const [failureCount, minutes] of [1, 5, 30, 120, 120].entries()) {
      await expect(repo.upstreams.recordModelsRefreshFailure({
        id: record.id,
        version: initial.version,
        error: { message: 'failure', at: now },
      })).resolves.toBe(true);
      const stored = await repo.upstreams.getById(record.id);
      expect(stored?.modelsCache.lastError).toEqual({ message: 'failure', at: now, failureCount: failureCount + 1 });
      const retryAt = modelsRefreshRetryAt(stored!.modelsCache.lastError!);
      expect(retryAt - now).toBe(minutes * 60_000);
      expect(await listDueModelsRefresh(repo, retryAt - 1)).toEqual([]);
      expect((await listDueModelsRefresh(repo, retryAt)).map(c => c.id)).toEqual([record.id]);
      now = retryAt;
    }
  });

  test('stale refresh due check delegates network requirement to upstream registry', async () => {
    const repo = await createRepo();
    const fetchedAt = 1_800_000_000_000;
    const staleNow = fetchedAt + AUTOMATIC_REFRESH_INTERVAL_MS;
    const cases: UpstreamRecord[] = [
      { ...record, id: 'up_remote', kind: 'copilot', sortOrder: 0, config: { baseUrl: 'https://mock.example.com' } },
      { ...record, id: 'up_hybrid_on', kind: 'custom', sortOrder: 1, config: { baseUrl: 'https://mock.example.com', modelsFetch: { enabled: true } } },
      { ...record, id: 'up_hybrid_off', kind: 'custom', sortOrder: 2, config: { baseUrl: 'https://mock.example.com', modelsFetch: { enabled: false } } },
      { ...record, id: 'up_manual', kind: 'azure', sortOrder: 3, config: { baseUrl: 'https://mock.example.com' } },
    ];
    for (const item of cases) {
      await saveUpstreamForTest(repo.upstreams, item);
      const stored = (await repo.upstreams.getById(item.id))!;
      await repo.upstreams.publishModelsRefresh({
        id: item.id,
        version: stored.version,
        revision: MODEL_CATALOG_REVISION,
        fetchedAt,
        models: [],
      });
    }

    expect(await listDueModelsRefresh(repo, staleNow - 1)).toEqual([]);
    expect((await listDueModelsRefresh(repo, staleNow)).map(c => c.id)).toEqual([
      'up_remote',
      'up_hybrid_on',
    ]);
    expect((await listDueModelsRefresh(repo, fetchedAt + 1_000, MODEL_CATALOG_REVISION + 1)).map(c => c.id)).toEqual([
      'up_remote',
      'up_hybrid_on',
      'up_hybrid_off',
      'up_manual',
    ]);
  });
});

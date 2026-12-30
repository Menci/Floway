import { beforeEach, describe, expect, test } from 'vitest';

import { AUTOMATIC_REFRESH_INTERVAL_MS, MODEL_CATALOG_REVISION } from '../../src/upstreams/models-cache-contract.ts';
import { listDueModelsRefresh } from '../../src/upstreams/models-refresh.ts';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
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

describe('models refresh scheduling', () => {
  beforeEach(() => {
    installMockUpstreamRegistrations();
  });

  test('derives exponential retry times from the persisted failure count and filters due list', async () => {
    const repo = new InMemoryRepo();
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
      const retryAt = now + minutes * 60_000;
      expect(await listDueModelsRefresh(repo, retryAt - 1)).toEqual([]);
      expect((await listDueModelsRefresh(repo, retryAt)).map(c => c.id)).toEqual([record.id]);
      now = retryAt;
    }
  });

  test('stale refresh due check delegates network requirement to upstream registry', async () => {
    const repo = new InMemoryRepo();
    const fetchedAt = 1_800_000_000_000;
    const staleNow = fetchedAt + AUTOMATIC_REFRESH_INTERVAL_MS;
    const cases: Array<{ record: UpstreamRecord; revision: number }> = [
      { record: { ...record, id: 'up_remote', kind: 'copilot', sortOrder: 0, config: { baseUrl: 'https://mock.example.com' } }, revision: MODEL_CATALOG_REVISION },
      { record: { ...record, id: 'up_hybrid_on', kind: 'custom', sortOrder: 1, config: { baseUrl: 'https://mock.example.com', modelsFetch: { enabled: true } } }, revision: MODEL_CATALOG_REVISION },
      { record: { ...record, id: 'up_hybrid_off', kind: 'custom', sortOrder: 2, config: { baseUrl: 'https://mock.example.com', modelsFetch: { enabled: false } } }, revision: MODEL_CATALOG_REVISION },
      { record: { ...record, id: 'up_manual', kind: 'azure', sortOrder: 3, config: { baseUrl: 'https://mock.example.com' } }, revision: MODEL_CATALOG_REVISION },
      { record: { ...record, id: 'up_stale_rev', kind: 'azure', sortOrder: 4, config: { baseUrl: 'https://mock.example.com' } }, revision: MODEL_CATALOG_REVISION - 1 },
    ];
    for (const item of cases) {
      await saveUpstreamForTest(repo.upstreams, item.record);
      const stored = (await repo.upstreams.getById(item.record.id))!;
      await repo.upstreams.publishModelsRefresh({
        id: item.record.id,
        version: stored.version,
        revision: item.revision,
        fetchedAt,
        models: [],
      });
    }

    expect((await listDueModelsRefresh(repo, staleNow)).map(c => c.id)).toEqual([
      'up_remote',
      'up_hybrid_on',
      'up_stale_rev',
    ]);
  });

  test('skips upstreams whose kind is not registered in upstreamRegistry', async () => {
    const repo = new InMemoryRepo();
    await saveUpstreamForTest(repo.upstreams, { ...record, id: 'up_unknown_plugin', kind: 'unloaded-plugin' });
    await saveUpstreamForTest(repo.upstreams, { ...record, id: 'up_known', kind: 'copilot' });

    const due = await listDueModelsRefresh(repo, 1_800_000_000_000);
    expect(due.map(item => item.id)).toEqual(['up_known']);
  });

  test('listDueModelsRefresh leases kinds sequentially when withPluginLease is provided', async () => {
    const repo = new InMemoryRepo();
    await saveUpstreamForTest(repo.upstreams, { ...record, id: 'up_lazy_a', kind: 'lazy-a', sortOrder: 0 });
    await saveUpstreamForTest(repo.upstreams, { ...record, id: 'up_lazy_b', kind: 'lazy-b', sortOrder: 1 });

    const active = new Set<string>();
    const leasedOrder: string[] = [];
    let maxConcurrent = 0;

    const due = await listDueModelsRefresh(repo, 1_800_000_000_000, async (requirements, fn) => {
      const kinds = requirements.upstreams ?? [];
      for (const kind of kinds) {
        leasedOrder.push(kind);
        active.add(kind);
      }
      maxConcurrent = Math.max(maxConcurrent, active.size);
      try {
        return await fn();
      } finally {
        for (const kind of kinds) active.delete(kind);
      }
    });

    expect(leasedOrder).toEqual(['lazy-a', 'lazy-b']);
    expect(maxConcurrent).toBe(1);
    expect(due).toEqual([]);
  });
});

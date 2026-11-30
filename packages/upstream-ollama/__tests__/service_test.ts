import { expect, test, vi } from 'vitest';

import { CREDIT_BALANCE, USAGE_TOTALS } from './usage-fixture.ts';
import { OLLAMA_ACCOUNT_PROBE_MIN_INTERVAL_MS } from '../src/account-probe.ts';
import { createOllamaActiveUsageService } from '../src/service.ts';
import { OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS } from '../src/usage-probe.ts';
import type { Fetcher, UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';

const cloudConfig = { baseUrl: 'https://ollama.test/proxy', apiKey: 'ollama-key', cloudUsage: true };

const baseRecord: UpstreamRecord = {
  id: 'ollama-service',
  kind: 'ollama',
  name: 'Ollama',
  config: cloudConfig,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '',
  updatedAt: '',
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
};

test('deduplicates active probes and guards persistence against upstream version changes', async () => {
  let state: unknown = null;
  let version = 1;
  const repo: UpstreamRuntimeRepo = {
    async recordUpstreamMetric() {},
    upstreams: {
      async getById() { return { ...baseRecord, state, version }; },
      async saveState(_id, mutate) { state = mutate(state, version); },
    },
  };
  const service = createOllamaActiveUsageService(() => repo);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fetcher = vi.fn<Fetcher>(async () => {
    started.resolve();
    await release.promise;
    return Response.json({ Name: 'Ollama account' });
  });
  const getFetcher = vi.fn(async () => fetcher);
  const target = { id: baseRecord.id, config: cloudConfig };
  const pending = service.refreshAccount(target, getFetcher);
  try {
    await started.promise;
    await service.refreshAccount(target, getFetcher);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(getFetcher).toHaveBeenCalledOnce();
    version++;
  } finally {
    release.resolve();
    await pending;
  }
  expect(state).toBeNull();

  await service.refreshAccount(target, getFetcher);
  await service.refreshAccount(target, getFetcher);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(getFetcher).toHaveBeenCalledTimes(2);
  expect(state).toMatchObject({ account: { name: 'Ollama account' }, usageProbe: null });
});

test('skips fetcher resolution when usage refresh is disabled, missing, config-drifted, or debounced', async () => {
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  let row: (UpstreamRecord & { version: number }) | null = null;
  const repo: UpstreamRuntimeRepo = {
    async recordUpstreamMetric() {},
    upstreams: {
      async getById() { return row; },
      async saveState(_id, mutate) {
        if (row !== null) row = { ...row, state: mutate(row.state, row.version) };
      },
    },
  };
  const service = createOllamaActiveUsageService(() => repo);
  const fetcher = vi.fn<Fetcher>(async url => {
    const path = new URL(url).pathname.replace(/^\/proxy/u, '');
    if (path === '/api/usage') return Response.json(USAGE_TOTALS);
    if (path === '/api/balance') return Response.json(CREDIT_BALANCE);
    return Response.json({ Name: 'Operator', Plan: 'free' });
  });
  const getFetcher = vi.fn(async () => fetcher);

  try {
    await service.refreshUsage({ id: baseRecord.id, config: { ...cloudConfig, cloudUsage: false } }, getFetcher);
    await service.refreshUsage({ id: baseRecord.id, config: cloudConfig }, getFetcher);
    expect(getFetcher).not.toHaveBeenCalled();

    row = { ...baseRecord, config: { ...cloudConfig, apiKey: 'other-key' }, version: 1 };
    await service.refreshUsage({ id: baseRecord.id, config: cloudConfig }, getFetcher);
    expect(getFetcher).not.toHaveBeenCalled();

    row = { ...baseRecord, version: 1 };
    await service.refreshUsage({ id: baseRecord.id, config: cloudConfig }, getFetcher);
    await service.refreshAccount({ id: baseRecord.id, config: cloudConfig }, getFetcher);
    expect(getFetcher).toHaveBeenCalledTimes(2);

    // Debounced immediately after refresh: fetcher is not even resolved.
    await service.refreshUsage({ id: baseRecord.id, config: cloudConfig }, getFetcher);
    await service.refreshAccount({ id: baseRecord.id, config: cloudConfig }, getFetcher);
    expect(getFetcher).toHaveBeenCalledTimes(2);

    clock.mockReturnValue(now + OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS);
    await service.refreshUsage({ id: baseRecord.id, config: cloudConfig }, getFetcher);
    await service.refreshAccount({ id: baseRecord.id, config: cloudConfig }, getFetcher);
    expect(getFetcher).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(now + OLLAMA_ACCOUNT_PROBE_MIN_INTERVAL_MS);
    await service.refreshAccount({ id: baseRecord.id, config: cloudConfig }, getFetcher);
    expect(getFetcher).toHaveBeenCalledTimes(4);
  } finally {
    clock.mockRestore();
  }
});

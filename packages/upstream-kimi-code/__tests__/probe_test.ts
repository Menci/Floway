import { afterEach, expect, test, vi } from 'vitest';

import { config, profile, recentState, record, usage } from './fixtures.ts';
import { MAX_KIMI_CODE_PROBE_BODY_BYTES } from '../src/fetch.ts';
import { createKimiCodeService, refreshKimiCodeAccountProbe, refreshKimiCodeUsageProbe, runKimiCodeScheduledTask } from '../src/probe.ts';
import { readKimiCodeUpstreamState } from '../src/state.ts';
import { testFetcher, withMockedFetch } from '@floway-dev/test-utils';
import { initUpstreamRuntimeRepo, type Fetcher, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

const createMemoryRepo = (initial: unknown = null, overrides: Partial<ReturnType<typeof record>> = {}) => {
  let state = initial;
  const metrics: Array<{ name: string; value: number }> = [];
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async (_id, name, _labels, value) => { metrics.push({ name, value }); },
    upstreams: {
      getById: async () => ({ ...record({ state, ...overrides }), version: 1 }),
      saveState: async (_id, update) => { state = update(state, 1); },
    },
  };
  return { repo, read: () => readKimiCodeUpstreamState(state), metrics };
};

const setupRepo = (initial: unknown = null) => {
  const memory = createMemoryRepo(initial);
  initUpstreamRuntimeRepo(() => memory.repo);
  return memory;
};

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

test.each([false, true])('quota probes preserve the raw current-generation or legacy body (%s) and record percentages', async legacy => {
  const repo = setupRepo();
  const body = usage(legacy);
  await withMockedFetch(request => {
    expect(request.url).toBe('https://api.kimi.com/coding/v1/usages');
    expect(request.method).toBe('GET');
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
    return Response.json(body);
  }, async () => {
    const observation = await refreshKimiCodeUsageProbe('up_kimi_code', config, testFetcher);
    expect(observation.data).toEqual(body);
    expect(repo.read().usageProbe).toEqual({ attemptedAt: expect.any(Number), observation, error: null });
    expect(repo.metrics).toEqual([{ name: 'quota.used_percent', value: 25 }, { name: 'quota.used_percent', value: 50 }]);
  });
});

test('failed probes retain the last successful observation and propagate the failure', async () => {
  const initial = recentState();
  const repo = setupRepo(initial);
  await withMockedFetch(() => new Response('temporarily unavailable', { status: 503 }), async () => {
    await expect(refreshKimiCodeUsageProbe('up_kimi_code', config, testFetcher)).rejects.toThrow('temporarily unavailable');
    await expect(refreshKimiCodeAccountProbe('up_kimi_code', config, testFetcher)).rejects.toThrow('temporarily unavailable');
  });
  expect(repo.read().usageProbe?.observation).toEqual(initial.usageProbe?.observation);
  expect(repo.read().accountProbe?.observation).toEqual(initial.accountProbe?.observation);
  expect(repo.read().usageProbe?.error).toContain('temporarily unavailable');
  expect(repo.read().accountProbe?.error).toContain('temporarily unavailable');
  expect(repo.metrics).toHaveLength(0);
});

test('older concurrent probes cannot replace newer state or metrics', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
  const repo = setupRepo();
  let resolveSlow!: (response: Response) => void;
  const slow: Fetcher = () => new Promise(resolve => { resolveSlow = resolve; });
  const first = refreshKimiCodeUsageProbe('up_kimi_code', config, slow);
  await vi.waitFor(() => expect(resolveSlow).toBeTypeOf('function'));
  vi.setSystemTime(2000);
  const newest = usage();
  newest.usages.limit_5h.used_ratio = 0.9;
  await refreshKimiCodeUsageProbe('up_kimi_code', config, async () => Response.json(newest));
  resolveSlow(Response.json(usage()));
  await first;
  expect(repo.read().usageProbe?.observation?.data).toEqual(newest);
  expect(repo.metrics).toHaveLength(2);
});

test('scheduled quota refresh succeeds even when the optional account endpoint fails', async () => {
  const repo = setupRepo();
  const fetcher: Fetcher = async url => url.endsWith('/usages') ? Response.json(usage()) : new Response('profile unavailable', { status: 404 });
  await expect(runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher })).rejects.toThrow(AggregateError);
  expect(repo.read().usageProbe?.observation?.data).toEqual(usage());
  expect(repo.read().accountProbe?.error).toContain('profile unavailable');
});

test('active service debounce, force refresh, deduplication, and scheduled intervals issue only due reads', async () => {
  const recent = createMemoryRepo(recentState());
  const recentService = createKimiCodeService(() => recent.repo);
  const calls: string[] = [];
  const fetcher: Fetcher = async url => { calls.push(url); return Response.json(url.endsWith('/usages') ? usage() : profile); };

  await recentService.refreshProbes('up_kimi_code', config, fetcher, false);
  expect(calls).toHaveLength(0);

  await recentService.refreshProbes('up_kimi_code', config, fetcher, true);
  expect(calls.map(url => new URL(url).pathname)).toEqual(['/coding/v1/usages']);
  calls.length = 0;

  const empty = createMemoryRepo(null);
  const emptyService = createKimiCodeService(() => empty.repo);
  let resolveUsage!: (response: Response) => void;
  let usageRequests = 0;
  const gatedFetcher: Fetcher = url => {
    calls.push(url);
    if (url.endsWith('/usages')) {
      usageRequests++;
      return new Promise(resolve => { resolveUsage = resolve; });
    }
    return Promise.resolve(Response.json(profile));
  };
  const first = emptyService.refreshProbes('up_kimi_code', config, gatedFetcher, false);
  const second = emptyService.refreshProbes('up_kimi_code', config, gatedFetcher, false);
  await vi.waitFor(() => expect(resolveUsage).toBeTypeOf('function'));
  resolveUsage(Response.json(usage()));
  await Promise.all([first, second]);
  expect(usageRequests).toBe(1);
  expect(calls.map(url => new URL(url).pathname).sort()).toEqual(['/coding/v1/me', '/coding/v1/usages']);
  calls.length = 0;

  setupRepo();
  await runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 0 }), { fetcher: async () => fetcher });
  await runKimiCodeScheduledTask(record({ enabled: false, state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher });
  await runKimiCodeScheduledTask(record({ usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher });
  await runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => null });
  expect(calls).toHaveLength(0);
});

test('active service ignores rotated credentials and empty upstream ids', async () => {
  const rotated = createMemoryRepo(null, { config: { ...config, apiKey: 'sk-kimi-rotated-key' } });
  const service = createKimiCodeService(() => rotated.repo);
  let fetched = 0;
  const fetcher: Fetcher = async () => { fetched++; return Response.json(usage()); };
  await service.refreshProbes('up_kimi_code', config, fetcher, true);
  await service.refreshProbes('', config, fetcher, true);
  expect(fetched).toBe(0);
});

test('probe responses exceeding the body bound reject with RangeError', async () => {
  const memory = createMemoryRepo(null);
  const service = createKimiCodeService(() => memory.repo);
  const oversized: Fetcher = async () => new Response(new Uint8Array(MAX_KIMI_CODE_PROBE_BODY_BYTES + 1));
  await expect(service.refreshProbes('up_kimi_code', config, oversized, true)).rejects.toThrow(AggregateError);
  expect(memory.read().usageProbe?.error).toContain(`exceeds ${MAX_KIMI_CODE_PROBE_BODY_BYTES} bytes`);
});

test('probe errors preserve the network error and any persistence failure', async () => {
  const network = new Error('network failed');
  const disk = new Error('write failed');
  initUpstreamRuntimeRepo(() => ({ recordUpstreamMetric: async () => {}, upstreams: { getById: async () => ({ ...record(), version: 1 }), saveState: async () => { throw disk; } } }));
  try {
    await refreshKimiCodeUsageProbe('up_kimi_code', config, () => Promise.reject(network));
    throw new Error('Expected failure');
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([network, disk]);
  }
});

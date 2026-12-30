import { afterEach, expect, test, vi } from 'vitest';

import { refreshKimiCodeAccountProbe, refreshKimiCodeUsageProbe, runKimiCodeScheduledTask } from '../src/probe.ts';
import { config, monthlyUsageWithWeeklyCounter, profile, recentState, record, usage, weeklyUsage } from './fixtures.ts';
import type { Fetcher } from '@floway-dev/http';
import { testFetcher, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamRuntimeRepo } from '@floway-dev/upstream';
import { readKimiCodeUpstreamState } from '@floway-dev/upstream-kimi-code-shared';

const setupRepo = (initial: unknown = null, version = 1) => {
  let state = initial;
  let currentVersion = version;
  const metrics: Array<{ name: string; value: number }> = [];
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async (_id, name, _labels, value) => { metrics.push({ name, value }); },
    upstreams: {
      getById: async () => ({ ...record({ state }), version: currentVersion }),
      saveState: async (_id, update) => { state = update(state, currentVersion); },
    },
  };
  return {
    repo,
    read: () => readKimiCodeUpstreamState(state),
    metrics,
    bumpVersion: (next: number) => { currentVersion = next; },
  };
};

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

test.each([
  ['monthly', usage()],
  ['weekly', weeklyUsage()],
  ['monthly ratios alongside weekly counters without limit_7d', monthlyUsageWithWeeklyCounter()],
] as const)('quota probes preserve the raw %s body and record percentages for served windows', async (_name, body) => {
  const repo = setupRepo();
  await withMockedFetch(request => {
    expect(request.url).toBe('https://api.kimi.com/coding/v1/usages');
    expect(request.method).toBe('GET');
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
    return Response.json(body);
  }, async () => {
    const observation = await refreshKimiCodeUsageProbe('up_kimi_code', config, testFetcher, repo.repo);
    expect(observation.data).toEqual(body);
    expect(repo.read().usageProbe).toEqual({ attemptedAt: expect.any(Number), observation, error: null });
    expect(repo.metrics).toEqual([{ name: 'quota.used_percent', value: 25 }, { name: 'quota.used_percent', value: 50 }]);
  });
});

test('a scheduled refresh recovers from a persisted limit_7d failure when monthly ratios arrive alongside usage counters', async () => {
  const failedState = {
    ...recentState(),
    usageProbe: {
      attemptedAt: Date.now() - 10 * 60_000,
      observation: { fetchedAt: Date.now() - 10 * 60_000, data: weeklyUsage() },
      error: 'Kimi Code usages.limit_7d must be an object',
    },
  };
  const repo = setupRepo(failedState);
  const body = monthlyUsageWithWeeklyCounter();
  const fetcher: Fetcher = async url => url.endsWith('/usages') ? Response.json(body) : Response.json(profile);

  await expect(runKimiCodeScheduledTask(record({ state: failedState, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo: repo.repo })).resolves.toBeUndefined();
  expect(repo.read().usageProbe).toMatchObject({ observation: { data: body }, error: null });
  expect(repo.metrics).toEqual([{ name: 'quota.used_percent', value: 25 }, { name: 'quota.used_percent', value: 50 }]);
});

test('failed probes retain the last successful observation and propagate the failure', async () => {
  const initial = recentState();
  const repo = setupRepo(initial);
  await withMockedFetch(() => new Response('temporarily unavailable', { status: 503 }), async () => {
    await expect(refreshKimiCodeUsageProbe('up_kimi_code', config, testFetcher, repo.repo)).rejects.toThrow('temporarily unavailable');
    await expect(refreshKimiCodeAccountProbe('up_kimi_code', config, testFetcher, repo.repo)).rejects.toThrow('temporarily unavailable');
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
  const first = refreshKimiCodeUsageProbe('up_kimi_code', config, slow, repo.repo);
  await vi.waitFor(() => expect(resolveSlow).toBeTypeOf('function'));
  vi.setSystemTime(2000);
  const newest = usage();
  newest.usages.limit_5h.used_ratio = 0.9;
  await refreshKimiCodeUsageProbe('up_kimi_code', config, async () => Response.json(newest), repo.repo);
  resolveSlow(Response.json(usage()));
  await first;
  expect(repo.read().usageProbe?.observation?.data).toEqual(newest);
  expect(repo.metrics).toHaveLength(2);
});

test('scheduled quota refresh succeeds even when the optional account endpoint fails', async () => {
  const repo = setupRepo();
  const fetcher: Fetcher = async url => url.endsWith('/usages') ? Response.json(usage()) : new Response('profile unavailable', { status: 404 });
  await expect(runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo: repo.repo })).rejects.toThrow(AggregateError);
  expect(repo.read().usageProbe?.observation?.data).toEqual(usage());
  expect(repo.read().accountProbe?.error).toContain('profile unavailable');
});

test('mid-flight version bump discards CAS write and scheduled opt-out/intervals issue only valid due reads', async () => {
  const emptyRepo = setupRepo(null);
  const calls: string[] = [];
  const fetcher: Fetcher = async url => { calls.push(url); return Response.json(url.endsWith('/usages') ? usage() : profile); };

  // Mid-flight version bump discards CAS write and emits zero metrics.
  const midFlightRepo = setupRepo(null, 1);
  await refreshKimiCodeUsageProbe(
    'up_kimi_code',
    config,
    async () => {
      midFlightRepo.bumpVersion(2);
      return Response.json(usage());
    },
    midFlightRepo.repo,
    1,
  );
  expect(midFlightRepo.read().usageProbe).toBeNull();
  expect(midFlightRepo.metrics).toHaveLength(0);

  await runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 0 }), { fetcher: async () => fetcher, repo: emptyRepo.repo });
  await runKimiCodeScheduledTask(record({ enabled: false, state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo: emptyRepo.repo });
  await runKimiCodeScheduledTask(record({ usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo: emptyRepo.repo });
  expect(calls).toHaveLength(0);
});

test('probe errors preserve the network error and any persistence failure', async () => {
  const network = new Error('network failed');
  const disk = new Error('write failed');
  const repo: UpstreamRuntimeRepo = { recordUpstreamMetric: async () => {}, upstreams: { getById: async () => ({ ...record(), version: 1 }), saveState: async () => { throw disk; } } };
  try {
    await refreshKimiCodeUsageProbe('up_kimi_code', config, () => Promise.reject(network), repo);
    throw new Error('Expected failure');
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([network, disk]);
  }
});

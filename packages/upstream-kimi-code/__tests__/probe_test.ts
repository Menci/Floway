import { afterEach, expect, test, vi } from 'vitest';

import { config, profile, recentState, record, usage } from './fixtures.ts';
import { detachKimiCodeProbes, refreshKimiCodeAccountProbe, refreshKimiCodeUsageProbe, runKimiCodeScheduledTask } from '../src/probe.ts';
import { readKimiCodeUpstreamState } from '../src/state.ts';
import type { Fetcher } from '@floway-dev/http';
import type { Logger } from '@floway-dev/pipeline';
import { stubUpstreamServices, testFetcher, withMockedFetch } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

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

test.each([false, true])('quota probes preserve the raw current-generation or legacy body (%s) and record percentages', async legacy => {
  const repo = setupRepo();
  const body = usage(legacy);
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

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

test('request-time debounce, opt-out, forced usage refresh, capture isolation, version fencing, and scheduled intervals issue only valid due reads', async () => {
  const recentRepo = setupRepo(recentState());
  const emptyRepo = setupRepo(null);
  const calls: string[] = [];
  let captureCalls = 0;
  const fetcher: Fetcher = async url => { calls.push(url); return Response.json(url.endsWith('/usages') ? usage() : profile); };

  const runDetached = async (repo: UpstreamRuntimeRepo, forceUsage: boolean, version = 1): Promise<void> => {
    const tasks: Promise<unknown>[] = [];
    const services = stubUpstreamServices({
      http: {
        fetcher: () => fetcher,
        capture: () => {
          captureCalls++;
          return {
            recordResponse: () => {},
            recordChunk: () => {},
            finish: () => {},
            cancel: () => {},
            fail: () => {},
          };
        },
      },
      repo,
    });
    detachKimiCodeProbes(
      toUpstreamSnapshot({ ...record(), version }),
      config,
      { detach: worker => { tasks.push(Promise.resolve().then(() => worker(services, noopLogger))); } },
      forceUsage,
    );
    await Promise.all(tasks);
  };

  await runDetached(recentRepo.repo, false);
  expect(calls).toHaveLength(0);

  await runDetached(recentRepo.repo, true);
  expect(calls.map(url => new URL(url).pathname)).toEqual(['/coding/v1/usages']);

  calls.length = 0;
  await runDetached(emptyRepo.repo, false);
  expect(calls.map(url => new URL(url).pathname).sort()).toEqual(['/coding/v1/me', '/coding/v1/usages']);
  expect(captureCalls).toBe(0);

  // Stale snapshot version bails before issuing any probe calls.
  calls.length = 0;
  const bumpedRepo = setupRepo(null, 2);
  await runDetached(bumpedRepo.repo, true, 1);
  expect(calls).toHaveLength(0);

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

  calls.length = 0;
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

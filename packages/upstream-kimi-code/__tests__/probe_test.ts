import { afterEach, expect, test, vi } from 'vitest';

import { config, profile, recentState, record, usage } from './fixtures.ts';
import { detachKimiCodeProbes, refreshKimiCodeAccountProbe, refreshKimiCodeUsageProbe, runKimiCodeScheduledTask } from '../src/probe.ts';
import { readKimiCodeUpstreamState } from '../src/state.ts';
import type { Logger, WorkerScope } from '@floway-dev/pipeline';
import { stubUpstreamServices, testFetcher, withMockedFetch } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type Fetcher, type UpstreamRuntimeRepo, type UpstreamServices } from '@floway-dev/upstream';

const setupRepo = (initial: unknown = null) => {
  let state = initial;
  const metrics: Array<{ name: string; value: number }> = [];
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async (_id, name, _labels, value) => { metrics.push({ name, value }); },
    upstreams: {
      getById: async () => ({ ...record({ state }), version: 1 }),
      saveState: async (_id, update) => { state = update(state, 1); },
    },
  };
  return { repo, read: () => readKimiCodeUpstreamState(state), metrics };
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
  child: () => noopLogger,
};

test('request-time debounce, opt-out, forced usage refresh and scheduled intervals issue only due reads', async () => {
  const recentRepo = setupRepo(recentState());
  const emptyRepo = setupRepo(null);
  const calls: string[] = [];
  const captureFlags: Array<boolean | undefined> = [];
  const fetcher: Fetcher = async url => { calls.push(url); return Response.json(url.endsWith('/usages') ? usage() : profile); };

  const runDetached = async (repo: UpstreamRuntimeRepo, forceUsage: boolean): Promise<void> => {
    const tasks: Promise<unknown>[] = [];
    const workerScope: WorkerScope<UpstreamServices> = {
      services: stubUpstreamServices({
        fetcher: (_upstream, options) => {
          captureFlags.push(options?.capture);
          return fetcher;
        },
        repo,
        log: noopLogger,
      }),
    };
    detachKimiCodeProbes(
      toUpstreamSnapshot(record()),
      config,
      { detach: worker => { tasks.push(Promise.resolve().then(() => worker(workerScope))); } },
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
  expect(captureFlags.every(flag => flag !== true)).toBe(true);

  calls.length = 0;
  await runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 0 }), { fetcher: async () => fetcher, repo: emptyRepo.repo });
  await runKimiCodeScheduledTask(record({ enabled: false, state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo: emptyRepo.repo });
  await runKimiCodeScheduledTask(record({ usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo: emptyRepo.repo });
  await runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => null, repo: emptyRepo.repo });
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

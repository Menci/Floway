import { afterEach, expect, test, vi } from 'vitest';

import { config, profile, recentState, record, usage } from './fixtures.ts';
import { kimiCodeActiveProbesStage } from '../src/pipelines/common/stages/active-probes.ts';
import { refreshKimiCodeAccountProbe, refreshKimiCodeUsageProbe, runKimiCodeScheduledTask } from '../src/probe.ts';
import { readKimiCodeUpstreamState } from '../src/state.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import {
  createTestHostScope,
  PIPELINE_CANARY_KEY,
  stubUpstreamServices,
  testFetcher,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  upstreamBaseFacts,
  type Fetcher,
  type UpstreamRuntimeRepo,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const createRepo = (initial: unknown = null) => {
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
  const { repo, read, metrics } = createRepo();
  const body = usage(legacy);
  await withMockedFetch(request => {
    expect(request.url).toBe('https://api.kimi.com/coding/v1/usages');
    expect(request.method).toBe('GET');
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
    return Response.json(body);
  }, async () => {
    const observation = await refreshKimiCodeUsageProbe('up_kimi_code', config, testFetcher, repo);
    expect(observation.data).toEqual(body);
    expect(read().usageProbe).toEqual({ attemptedAt: expect.any(Number), observation, error: null });
    expect(metrics).toEqual([{ name: 'quota.used_percent', value: 25 }, { name: 'quota.used_percent', value: 50 }]);
  });
});

test('failed probes retain the last successful observation and propagate the failure', async () => {
  const initial = recentState();
  const { repo, read, metrics } = createRepo(initial);
  await withMockedFetch(() => new Response('temporarily unavailable', { status: 503 }), async () => {
    await expect(refreshKimiCodeUsageProbe('up_kimi_code', config, testFetcher, repo)).rejects.toThrow('temporarily unavailable');
    await expect(refreshKimiCodeAccountProbe('up_kimi_code', config, testFetcher, repo)).rejects.toThrow('temporarily unavailable');
  });
  expect(read().usageProbe?.observation).toEqual(initial.usageProbe?.observation);
  expect(read().accountProbe?.observation).toEqual(initial.accountProbe?.observation);
  expect(read().usageProbe?.error).toContain('temporarily unavailable');
  expect(read().accountProbe?.error).toContain('temporarily unavailable');
  expect(metrics).toHaveLength(0);
});

test('older concurrent probes cannot replace newer state or metrics', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
  const { repo, read, metrics } = createRepo();
  let resolveSlow!: (response: Response) => void;
  const slow: Fetcher = () => new Promise(resolve => { resolveSlow = resolve; });
  const first = refreshKimiCodeUsageProbe('up_kimi_code', config, slow, repo);
  await vi.waitFor(() => expect(resolveSlow).toBeTypeOf('function'));
  vi.setSystemTime(2000);
  const newest = usage();
  newest.usages.limit_5h.used_ratio = 0.9;
  await refreshKimiCodeUsageProbe('up_kimi_code', config, async () => Response.json(newest), repo);
  resolveSlow(Response.json(usage()));
  await first;
  expect(read().usageProbe?.observation?.data).toEqual(newest);
  expect(metrics).toHaveLength(2);
});

test('scheduled quota refresh succeeds even when the optional account endpoint fails', async () => {
  const { repo, read } = createRepo();
  const fetcher: Fetcher = async url => url.endsWith('/usages') ? Response.json(usage()) : new Response('profile unavailable', { status: 404 });
  await expect(runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo })).rejects.toThrow(AggregateError);
  expect(read().usageProbe?.observation?.data).toEqual(usage());
  expect(read().accountProbe?.error).toContain('profile unavailable');
});

test('request-time debounce, opt-out, auxiliary fetcher, canary preservation, and scheduled intervals issue only due reads', async () => {
  const calls: string[] = [];
  const purposes: Array<'data-plane' | 'auxiliary' | undefined> = [];
  const fetcher: Fetcher = async url => { calls.push(url); return Response.json(url.endsWith('/usages') ? usage() : profile); };

  const space = withCanarySpace(upstreamBaseFacts);
  const terminal = space.defineStage({
    name: 'stub-http',
    request: { needs: { upstream: required<UpstreamSnapshot>() } },
    return: { provides: { http: required<HttpResponseFact | null>(), [PIPELINE_CANARY_KEY]: optional<unknown>() } },
    execute: async () => withCanaryResponse({
      http: { status: 200, headers: [], body: null, startedAt: 1 },
    }, 'kimi-probes-canary'),
  });
  const entry = asEntry(space.compose('test:kimi-probes', {
    entry: { upstream: required<UpstreamSnapshot>() },
    exit: withCanaryExit({ http: required<HttpResponseFact | null>() }),
    stages: [kimiCodeActiveProbesStage],
    ending: terminal,
  }));

  const runStageWithState = async (initialState: unknown) => {
    const { repo } = createRepo(initialState);
    const { host, settle, errors } = createTestHostScope();
    const call = host.run(entry, {
      upstream: toUpstreamSnapshot(record()),
    }, {
      services: stubUpstreamServices({
        repo,
        fetcher: async (_upstream, options) => {
          purposes.push(options?.purpose);
          return fetcher;
        },
      }),
    });
    const result = await call;
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
    expect(result[PIPELINE_CANARY_KEY]).toBe('kimi-probes-canary');
  };

  await runStageWithState(recentState());
  expect(calls).toHaveLength(0);

  await runStageWithState(null);
  expect(calls.map(url => new URL(url).pathname).sort()).toEqual(['/coding/v1/me', '/coding/v1/usages']);
  expect(purposes).toEqual(['auxiliary']);

  calls.length = 0;
  const { repo } = createRepo();
  await runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 0 }), { fetcher: async () => fetcher, repo });
  await runKimiCodeScheduledTask(record({ enabled: false, state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo });
  await runKimiCodeScheduledTask(record({ usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo });
  await runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => null, repo });
  expect(calls).toHaveLength(0);
});

test('probe errors preserve the network error and any persistence failure', async () => {
  const network = new Error('network failed');
  const disk = new Error('write failed');
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...record(), version: 1 }),
      saveState: async () => { throw disk; },
    },
  };
  try {
    await refreshKimiCodeUsageProbe('up_kimi_code', config, () => Promise.reject(network), repo);
    throw new Error('Expected failure');
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([network, disk]);
  }
});

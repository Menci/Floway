import { afterEach, expect, test, vi } from 'vitest';

import { config, profile, recentState, record, usage } from './fixtures.ts';
import { kimiCodeUpstreamPlugin } from '../src/index.ts';
import { kimiCodeActiveProbesStage } from '../src/pipelines/common/stages/active-probes.ts';
import { refreshKimiCodeAccountProbe, refreshKimiCodeUsageProbe, runKimiCodeScheduledTask } from '../src/probe.ts';
import { readKimiCodeUpstreamState } from '../src/state.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import {
  createTestHostScope,
  PIPELINE_CANARY_KEY,
  stubUpstreamModel,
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
  type UpstreamFetcherOptions,
  type UpstreamRuntimeRepo,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const createRepo = (initial: unknown = null) => {
  let state = initial;
  const metrics: { name: string; value: number }[] = [];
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
  const store = createRepo();
  const body = usage(legacy);
  await withMockedFetch(request => {
    expect(request.url).toBe('https://api.kimi.com/coding/v1/usages');
    expect(request.method).toBe('GET');
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
    return Response.json(body);
  }, async () => {
    const observation = await refreshKimiCodeUsageProbe('up_kimi_code', config, testFetcher, store.repo);
    expect(observation.data).toEqual(body);
    expect(store.read().usageProbe).toEqual({ attemptedAt: expect.any(Number), observation, error: null });
    expect(store.metrics).toEqual([{ name: 'quota.used_percent', value: 25 }, { name: 'quota.used_percent', value: 50 }]);
  });
});

test('failed probes retain the last successful observation and propagate the failure', async () => {
  const initial = recentState();
  const store = createRepo(initial);
  await withMockedFetch(() => new Response('temporarily unavailable', { status: 503 }), async () => {
    await expect(refreshKimiCodeUsageProbe('up_kimi_code', config, testFetcher, store.repo)).rejects.toThrow('temporarily unavailable');
    await expect(refreshKimiCodeAccountProbe('up_kimi_code', config, testFetcher, store.repo)).rejects.toThrow('temporarily unavailable');
  });
  expect(store.read().usageProbe?.observation).toEqual(initial.usageProbe?.observation);
  expect(store.read().accountProbe?.observation).toEqual(initial.accountProbe?.observation);
  expect(store.read().usageProbe?.error).toContain('temporarily unavailable');
  expect(store.read().accountProbe?.error).toContain('temporarily unavailable');
  expect(store.metrics).toHaveLength(0);
});

test('older concurrent probes cannot replace newer state or metrics', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
  const store = createRepo();
  let resolveSlow!: (response: Response) => void;
  const slow: Fetcher = () => new Promise(resolve => { resolveSlow = resolve; });
  const first = refreshKimiCodeUsageProbe('up_kimi_code', config, slow, store.repo);
  await vi.waitFor(() => expect(resolveSlow).toBeTypeOf('function'));
  vi.setSystemTime(2000);
  const newest = usage();
  newest.usages.limit_5h.used_ratio = 0.9;
  await refreshKimiCodeUsageProbe('up_kimi_code', config, async () => Response.json(newest), store.repo);
  resolveSlow(Response.json(usage()));
  await first;
  expect(store.read().usageProbe?.observation?.data).toEqual(newest);
  expect(store.metrics).toHaveLength(2);
});

test('scheduled quota refresh succeeds even when the optional account endpoint fails', async () => {
  const store = createRepo();
  const fetcher: Fetcher = async url => url.endsWith('/usages') ? Response.json(usage()) : new Response('profile unavailable', { status: 404 });
  await expect(runKimiCodeScheduledTask(
    record({ state: null, usageRefreshIntervalMinutes: 5 }),
    { fetcher: async () => fetcher, repo: store.repo },
  )).rejects.toThrow(AggregateError);
  expect(store.read().usageProbe?.observation?.data).toEqual(usage());
  expect(store.read().accountProbe?.error).toContain('profile unavailable');
});

test('request-time detached probes respect debounce, use purpose:auxiliary, and scheduled intervals issue only due reads', async () => {
  const calls: string[] = [];
  const fetcherOptions: (UpstreamFetcherOptions | undefined)[] = [];
  const fetcher: Fetcher = async url => {
    calls.push(url);
    if (url.endsWith('/usages')) return Response.json(usage());
    if (url.endsWith('/me')) return Response.json(profile);
    return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const entry = asEntry(kimiCodeUpstreamPlugin.pipelines.openaiChatCompletions!);
  const model = stubUpstreamModel({ upstreamModelId: 'k3', upstreamData: { standardModelId: 'k3' } });

  // Fresh state -> debounced; detached worker does not request an auxiliary fetcher.
  {
    const freshStore = createRepo(recentState());
    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      { 'http.headers': [], upstream: toUpstreamSnapshot(record()), model, payload: { model: 'k3', messages: [] } },
      {
        services: stubUpstreamServices({
          repo: freshStore.repo,
          fetcher: async (_upstream, options) => {
            fetcherOptions.push(options);
            return fetcher;
          },
        }),
      },
    );
    await call;
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
    expect(calls.map(url => new URL(url).pathname)).toEqual(['/coding/v1/chat/completions']);
    expect(fetcherOptions).toEqual([undefined]);
  }

  // Empty state -> both probes due, dispatched with purpose: 'auxiliary'.
  calls.length = 0;
  fetcherOptions.length = 0;
  {
    const emptyStore = createRepo(null);
    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      { 'http.headers': [], upstream: toUpstreamSnapshot(record()), model, payload: { model: 'k3', messages: [] } },
      {
        services: stubUpstreamServices({
          repo: emptyStore.repo,
          fetcher: async (_upstream, options) => {
            fetcherOptions.push(options);
            return fetcher;
          },
        }),
      },
    );
    await call;
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
    expect(calls.map(url => new URL(url).pathname).sort()).toEqual(['/coding/v1/chat/completions', '/coding/v1/me', '/coding/v1/usages']);
    expect(fetcherOptions).toEqual([undefined, { purpose: 'auxiliary' }]);
  }

  // Scheduled task opt-outs and fresh intervals issue zero calls.
  calls.length = 0;
  const scheduledStore = createRepo(null);
  await runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 0 }), { fetcher: async () => fetcher, repo: scheduledStore.repo });
  await runKimiCodeScheduledTask(record({ enabled: false, state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo: scheduledStore.repo });
  await runKimiCodeScheduledTask(record({ usageRefreshIntervalMinutes: 5 }), { fetcher: async () => fetcher, repo: scheduledStore.repo });
  await runKimiCodeScheduledTask(record({ state: null, usageRefreshIntervalMinutes: 5 }), { fetcher: async () => null, repo: scheduledStore.repo });
  expect(calls).toHaveLength(0);
});

test('kimiCodeActiveProbesStage preserves canary keys and routes detached probe errors to waitUntil without console.warn', async () => {
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const canarySpace = withCanarySpace(upstreamBaseFacts);
  const canaryToken = 'kimi-probe-canary';
  const store = createRepo({ usageProbe: null, accountProbe: recentState().accountProbe });

  const entry = asEntry(canarySpace.compose('test:kimi-active-probes-canary', {
    entry: { upstream: required<UpstreamSnapshot>() },
    exit: withCanaryExit({ http: required<HttpResponseFact | null>() }),
    stages: [kimiCodeActiveProbesStage],
    ending: canarySpace.defineStage({
      name: 'stub-http',
      return: { provides: withCanaryExit({ http: required<HttpResponseFact | null>() }) },
      execute: async () => withCanaryResponse({
        http: { status: 200, headers: [], body: null, startedAt: 0 },
      }, canaryToken),
    }),
  }));

  const { host, errors, settle } = createTestHostScope();
  const call = host.run(
    entry,
    { upstream: toUpstreamSnapshot(record()) },
    {
      services: stubUpstreamServices({
        repo: store.repo,
        fetcher: async () => async () => new Response('usage outage', { status: 503 }),
      }),
    },
  );
  const res = await call;
  expect(res[PIPELINE_CANARY_KEY]).toBe(canaryToken);
  host.discard(call);
  host.close();
  await settle();

  expect(errors).toHaveLength(1);
  expect(warnSpy).not.toHaveBeenCalled();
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

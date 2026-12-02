import { test, vi } from 'vitest';

import { CREDIT_BALANCE as BALANCE_BODY, USAGE_TOTALS as USAGE_BODY } from './usage-fixture.ts';
import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaUpstreamPlugin } from '../src/index.ts';
import { readOllamaUpstreamState } from '../src/state.ts';
import {
  isOllamaUsageEnabled,
  OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS,
  refreshOllamaUsageProbe,
} from '../src/usage-probe.ts';
import { asEntry } from '@floway-dev/pipeline';
import {
  assertEquals,
  assertRejects,
  createTestHostScope,
  stubUpstreamModel,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  type UpstreamFetcherOptions,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const UPSTREAM_ID = 'up_ollama_usage';

const cloudRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: UPSTREAM_ID,
  kind: 'ollama',
  name: 'Ollama Cloud',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_test', cloudUsage: true, models: [] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const createStateRepo = (state: unknown = null) => {
  let current = state;
  const writes: unknown[] = [];
  const metrics: { name: string; labels: Record<string, string | number | boolean | null>; value: number; timestamp: number }[] = [];
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async (_upstreamId, name, labels, value, timestamp) => {
      metrics.push({ name, labels: { ...labels }, value, timestamp });
    },
    upstreams: {
      getById: async () => ({ ...cloudRecord(), state: current, version: 1 }),
      saveState: async (_id, mutate) => {
        current = mutate(current, 1);
        writes.push(current);
      },
    },
  };
  return { repo, read: () => readOllamaUpstreamState(current), writes, metrics };
};

test('a failed endpoint preserves both prior readings and records one refresh outcome', async () => {
  const failedPath = '/api/balance';
  const { config } = assertOllamaUpstreamRecord(cloudRecord());
  const store = createStateRepo();
  await withMockedFetch(
    request => Response.json(new URL(request.url).pathname === '/api/usage' ? USAGE_BODY : BALANCE_BODY),
    () => refreshOllamaUsageProbe(UPSTREAM_ID, config, directFetcher, store.repo),
  );
  const observed = store.read();
  assertEquals(observed.usageProbe?.observation?.data.usage, USAGE_BODY);
  assertEquals(observed.usageProbe?.observation?.data.balance, BALANCE_BODY);
  assertEquals(store.writes.length, 1);
  assertEquals(store.metrics.map(({ name, labels, value }) => [name, labels, value]), [
    ['balance.usd', { source: 'included' }, 18], ['allowance.usd', { source: 'included' }, 60],
    ['balance.usd', { source: 'purchased' }, 25], ['activity.cost_usd', { range: '7d' }, 3.25],
  ]);

  await withMockedFetch(
    request => new URL(request.url).pathname === failedPath
      ? new Response('invalid credentials', { status: 401 })
      : Response.json({ changed: true }),
    () => assertRejects(() => refreshOllamaUsageProbe(UPSTREAM_ID, config, directFetcher, store.repo)),
  );
  const after = store.read();
  assertEquals(after.usageProbe?.observation, observed.usageProbe?.observation);
  assertEquals(after.usageProbe?.error, `Ollama ${failedPath} returned 401: invalid credentials`);
  assertEquals(store.writes.length, 2);
  assertEquals(store.metrics.length, 4);
});

test('usage is probed when the operator enabled it and a key is configured, and not otherwise', () => {
  const enabled = (config: Record<string, unknown>) =>
    isOllamaUsageEnabled(assertOllamaUpstreamRecord(cloudRecord({ config })).config);

  assertEquals(enabled({ baseUrl: 'https://ollama.com', apiKey: 'k', cloudUsage: true, models: [] }), true);
  assertEquals(enabled({ baseUrl: 'https://ollama.example.com', apiKey: 'k', cloudUsage: true, models: [] }), true);
  assertEquals(enabled({ baseUrl: 'https://ollama.com', cloudUsage: true, models: [] }), false);
  assertEquals(enabled({ baseUrl: 'https://ollama.com', apiKey: 'k', models: [] }), false);
});

const callChat = async (
  record: UpstreamRecord,
  repo: UpstreamRuntimeRepo,
  onUsageProbe: (path: string) => void,
  fetcherCalls: (UpstreamFetcherOptions | undefined)[],
): Promise<readonly unknown[]> => {
  const entry = asEntry(ollamaUpstreamPlugin.pipelines.openaiChatCompletions!);
  const { host, errors, settle } = createTestHostScope();
  await withMockedFetch(
    request => {
      const path = new URL(request.url).pathname;
      if (path === '/api/usage' || path === '/api/balance') {
        onUsageProbe(path);
        return Response.json(path === '/api/usage' ? USAGE_BODY : BALANCE_BODY);
      }
      if (path === '/api/me') {
        return Response.json({ Plan: 'pro', Name: 'op', Email: 'op@example.com' });
      }
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    async () => {
      const call = host.run(
        entry,
        {
          'http.headers': [],
          upstream: toUpstreamSnapshot(record),
          model: stubUpstreamModel({ upstreamModelId: 'gpt-oss:120b', upstreamData: 'gpt-oss:120b' }),
          payload: { model: 'gpt-oss:120b', messages: [] },
        },
        {
          services: stubUpstreamServices({
            repo,
            fetcher: async (_upstream, options) => {
              fetcherCalls.push(options);
              return directFetcher;
            },
          }),
        },
      );
      await call;
      host.abort(call).discard();
      host.close();
      await settle();
    },
  );
  return errors;
};

test('an inference call detaches auxiliary probes via purpose:auxiliary, and stored attempt time debounces the next one', async () => {
  const probes: string[] = [];
  const fetcherCalls: (UpstreamFetcherOptions | undefined)[] = [];

  const freshStore = createStateRepo(null);
  assertEquals(await callChat(cloudRecord(), freshStore.repo, path => { probes.push(path); }, fetcherCalls), []);
  assertEquals(probes, ['/api/usage', '/api/balance']);
  // First fetcher call is the data-plane dial (no auxiliary purpose), second is the detached worker with purpose:'auxiliary'.
  assertEquals(fetcherCalls, [undefined, { purpose: 'auxiliary' }]);

  const justProbed = {
    usageProbe: { attemptedAt: Date.now(), observation: null, error: null },
    account: { fetchedAt: Date.now(), plan: 'pro', name: null, email: null },
  };
  const debouncedStore = createStateRepo(justProbed);
  fetcherCalls.length = 0;
  assertEquals(await callChat(cloudRecord(), debouncedStore.repo, path => { probes.push(path); }, fetcherCalls), []);
  assertEquals(probes.length, 2);
  // Neither probe is due, so the detached worker never asks for an auxiliary fetcher.
  assertEquals(fetcherCalls, [undefined]);

  const stale = {
    usageProbe: { attemptedAt: Date.now() - OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS, observation: null, error: null },
    account: { fetchedAt: Date.now(), plan: 'pro', name: null, email: null },
  };
  const staleStore = createStateRepo(stale);
  assertEquals(await callChat(cloudRecord(), staleStore.repo, path => { probes.push(path); }, fetcherCalls), []);
  assertEquals(probes, ['/api/usage', '/api/balance', '/api/usage', '/api/balance']);
});

test('detached probe failure routes to waitUntil without catch-warn double logging', async () => {
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const store = createStateRepo({
      usageProbe: null,
      account: { fetchedAt: Date.now(), plan: 'pro', name: null, email: null },
    });
    const entry = asEntry(ollamaUpstreamPlugin.pipelines.openaiChatCompletions!);
    const { host, errors, settle } = createTestHostScope();

    await withMockedFetch(
      request => {
        const path = new URL(request.url).pathname;
        if (path === '/api/usage' || path === '/api/balance') {
          return new Response('upstream outage', { status: 503 });
        }
        return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
      async () => {
        const call = host.run(
          entry,
          {
            'http.headers': [],
            upstream: toUpstreamSnapshot(cloudRecord()),
            model: stubUpstreamModel({ upstreamModelId: 'gpt-oss:120b' }),
            payload: { model: 'gpt-oss:120b', messages: [] },
          },
          { services: stubUpstreamServices({ repo: store.repo, fetcher: async () => directFetcher }) },
        );
        const result = await call;
        assertEquals(result.outcome.kind, 'stream');
        host.abort(call).discard();
        host.close();
        await settle();
      },
    );

    assertEquals(errors.length, 1);
    assertEquals(warnSpy.mock.calls.length, 0);
  } finally {
    warnSpy.mockRestore();
  }
});

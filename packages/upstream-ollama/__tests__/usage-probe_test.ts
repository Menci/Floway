import { test } from 'vitest';

import { CREDIT_BALANCE as BALANCE_BODY, USAGE_TOTALS as USAGE_BODY } from './usage-fixture.ts';
import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { readOllamaUpstreamState } from '../src/state.ts';
import { createOllamaUpstream } from '../src/upstream.ts';
import {
  OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS,
  isOllamaUsageEnabled,
  refreshOllamaUsageProbe,
} from '../src/usage-probe.ts';
import { assertEquals, assertRejects, noopUpstreamCallOptions, stubUpstreamModel, withMockedFetch } from '@floway-dev/test-utils';
import { directFetcher, type UpstreamRecord, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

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

// Creates a repo whose single row starts from `state` and records every write.
const withStateRepo = (state: unknown = null) => {
  let current = state;
  const writes: unknown[] = [];
  const metrics: Array<{ name: string; labels: Record<string, string | number | boolean | null>; value: number; timestamp: number }> = [];
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async (_upstreamId, name, labels, value, timestamp) => { metrics.push({ name, labels: { ...labels }, value, timestamp }); },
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
  const stateRepo = withStateRepo();
  await withMockedFetch(
    request => Response.json(new URL(request.url).pathname === '/api/usage' ? USAGE_BODY : BALANCE_BODY),
    () => refreshOllamaUsageProbe(UPSTREAM_ID, config, directFetcher, stateRepo.repo),
  );
  const observed = stateRepo.read();
  assertEquals(observed.usageProbe?.observation?.data.usage, USAGE_BODY);
  assertEquals(observed.usageProbe?.observation?.data.balance, BALANCE_BODY);
  assertEquals(stateRepo.writes.length, 1);
  assertEquals(stateRepo.metrics.map(({ name, labels, value }) => [name, labels, value]), [
    ['balance.usd', { source: 'included' }, 18], ['allowance.usd', { source: 'included' }, 60],
    ['balance.usd', { source: 'purchased' }, 25], ['activity.cost_usd', { range: '7d' }, 3.25],
  ]);

  await withMockedFetch(
    request => new URL(request.url).pathname === failedPath
      ? new Response('invalid credentials', { status: 401 })
      : Response.json({ changed: true }),
    () => assertRejects(() => refreshOllamaUsageProbe(UPSTREAM_ID, config, directFetcher, stateRepo.repo)),
  );
  const after = stateRepo.read();
  assertEquals(after.usageProbe?.observation, observed.usageProbe?.observation);
  assertEquals(after.usageProbe?.error, `Ollama ${failedPath} returned 401: invalid credentials`);
  assertEquals(stateRepo.writes.length, 2);
  assertEquals(stateRepo.metrics.length, 4);
});

test('usage is probed when the operator enabled it and a key is configured, and not otherwise', () => {
  const enabled = (config: Record<string, unknown>) =>
    isOllamaUsageEnabled(assertOllamaUpstreamRecord(cloudRecord({ config })).config);

  assertEquals(enabled({ baseUrl: 'https://ollama.com', apiKey: 'k', cloudUsage: true, models: [] }), true);
  // The option is the operator's answer, so it carries an upstream reached
  // through their own domain.
  assertEquals(enabled({ baseUrl: 'https://ollama.example.com', apiKey: 'k', cloudUsage: true, models: [] }), true);
  // No key to authenticate the read with.
  assertEquals(enabled({ baseUrl: 'https://ollama.com', cloudUsage: true, models: [] }), false);
  // The cloud endpoint alone does not turn it on; the stored option does.
  assertEquals(enabled({ baseUrl: 'https://ollama.com', apiKey: 'k', models: [] }), false);
});

// Drives the provider rather than the probe helpers so the arming decision —
// which call consumes the account's windows, and what the debounce reads — is
// exercised where it is made.
const callChat = async (record: UpstreamRecord, repo: UpstreamRuntimeRepo, onUsageProbe: (path: string) => void): Promise<void> => {
  const provider = createOllamaUpstream(record);
  const pending: Promise<unknown>[] = [];
  await withMockedFetch(
    request => {
      const path = new URL(request.url).pathname;
      if (path === '/api/usage' || path === '/api/balance') {
        onUsageProbe(path);
        return Response.json(path === '/api/usage' ? USAGE_BODY : BALANCE_BODY);
      }
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    async () => {
      await provider.instance.callOpenAIChatCompletions(
        stubUpstreamModel({ upstreamData: 'gpt-oss:120b' }),
        { messages: [] },
        undefined,
        noopUpstreamCallOptions({ repo, waitUntil: promise => { pending.push(promise); } }),
      );
      await Promise.all(pending);
    },
  );
};

test('an inference call arms the probe, and the stored attempt time debounces the next one', async () => {
  const { repo } = withStateRepo();
  const probes: string[] = [];
  await callChat(cloudRecord(), repo, path => { probes.push(path); });
  assertEquals(probes, ['/api/usage', '/api/balance']);

  const justProbed = { usageProbe: { attemptedAt: Date.now(), observation: null, error: null } };
  await callChat(cloudRecord({ state: justProbed }), repo, path => { probes.push(path); });
  assertEquals(probes.length, 2);

  const stale = { usageProbe: { attemptedAt: Date.now() - OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS, observation: null, error: null } };
  await callChat(cloudRecord({ state: stale }), repo, path => { probes.push(path); });
  assertEquals(probes, ['/api/usage', '/api/balance', '/api/usage', '/api/balance']);
});

import { test } from 'vitest';

import { CREDIT_BALANCE as BALANCE_BODY, USAGE_TOTALS as USAGE_BODY } from './usage-fixture.ts';
import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaUpstreamPlugin } from '../src/index.ts';
import { ollamaActiveProbesStage } from '../src/pipelines/common/stages/active-probes.ts';
import { readOllamaUpstreamState } from '../src/state.ts';
import {
  OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS,
  isOllamaUsageEnabled,
  refreshOllamaUsageProbe,
} from '../src/usage-probe.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import {
  assertEquals,
  assertExists,
  assertRejects,
  collectManagedStream,
  createTestHostScope,
  PIPELINE_CANARY_KEY,
  stubUpstreamModel,
  stubUpstreamServices,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  upstreamBaseFacts,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamSnapshot,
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
  config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_test', cloudUsage: true },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

// Builds a repo whose single row starts from `state` and records every write.
const createStateRepo = (state: unknown = null) => {
  let current = state;
  const writes: unknown[] = [];
  const metrics: Array<{ name: string; labels: Record<string, string | number | boolean | null>; value: number; timestamp: number }> = [];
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
  const stateRepo = createStateRepo();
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

  assertEquals(enabled({ baseUrl: 'https://ollama.com', apiKey: 'k', cloudUsage: true }), true);
  // The option is the operator's answer, so it carries an upstream reached
  // through their own domain.
  assertEquals(enabled({ baseUrl: 'https://ollama.example.com', apiKey: 'k', cloudUsage: true }), true);
  // No key to authenticate the read with.
  assertEquals(enabled({ baseUrl: 'https://ollama.com', cloudUsage: true }), false);
  // The cloud endpoint alone does not turn it on; the stored option does.
  assertEquals(enabled({ baseUrl: 'https://ollama.com', apiKey: 'k' }), false);
});

// Drives the pipeline rather than the probe helpers so the arming decision —
// which call consumes the account's windows, and what the debounce reads — is
// exercised where it is made.
const callChat = async (
  record: UpstreamRecord,
  repo: UpstreamRuntimeRepo,
  onUsageProbe: (path: string) => void,
): Promise<void> => {
  const pipeline = ollamaUpstreamPlugin.pipelines.openaiChatCompletions;
  assertExists(pipeline);
  const space = upstreamOperationFacts<'openaiChatCompletions'>();
  const dispatch = space.defineStage({
    name: 'test-mount:openaiChatCompletions',
    request: { needs: upstreamEntrySlots<'openaiChatCompletions'>() },
    into: { upstream: { response: { needs: upstreamExitSlots<'openaiChatCompletions'>() } } },
    execute: async (facts, scope) => await scope.into.upstream(facts),
  });
  const entry = asEntry(space.compose('test-entry:openaiChatCompletions', {
    entry: upstreamEntrySlots<'openaiChatCompletions'>(),
    exit: upstreamExitSlots<'openaiChatCompletions'>(),
    stages: [],
    ending: dispatch,
    targets: { upstream: pipeline },
  }));
  const { host, settle, errors } = createTestHostScope();
  await withMockedFetch(
    request => {
      const path = new URL(request.url).pathname;
      if (path === '/api/usage' || path === '/api/balance') {
        onUsageProbe(path);
        return Response.json(path === '/api/usage' ? USAGE_BODY : BALANCE_BODY);
      }
      if (path === '/api/me') return Response.json({ Plan: 'pro' });
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    async () => {
      const call = host.run(entry, {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: stubUpstreamModel({ id: 'gpt-oss:120b', upstreamModelId: 'gpt-oss:120b', upstreamData: 'gpt-oss:120b' }),
        payload: { model: 'gpt-oss:120b', messages: [] },
      }, {
        services: stubUpstreamServices({ repo, fetcher: async () => directFetcher }),
      });
      const result = await call;
      if (result.outcome.kind === 'stream') {
        await collectManagedStream(host, result.outcome.stream);
      }
      host.abort(call).discard();
      host.close();
      await settle();
    },
  );
  assertEquals(errors, []);
};

test('an inference call arms the probe, and the stored attempt time debounces the next one', async () => {
  const probes: string[] = [];
  await callChat(cloudRecord(), createStateRepo().repo, path => { probes.push(path); });
  assertEquals(probes, ['/api/usage', '/api/balance']);

  const justProbed = { usageProbe: { attemptedAt: Date.now(), observation: null, error: null }, account: { fetchedAt: Date.now(), plan: 'pro', name: null, email: null } };
  await callChat(cloudRecord(), createStateRepo(justProbed).repo, path => { probes.push(path); });
  assertEquals(probes.length, 2);

  const stale = { usageProbe: { attemptedAt: Date.now() - OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS, observation: null, error: null }, account: { fetchedAt: Date.now(), plan: 'pro', name: null, email: null } };
  await callChat(cloudRecord(), createStateRepo(stale).repo, path => { probes.push(path); });
  assertEquals(probes, ['/api/usage', '/api/balance', '/api/usage', '/api/balance']);
});

test('ollamaActiveProbesStage preserves response canary', async () => {
  const space = withCanarySpace(upstreamBaseFacts);
  const terminal = space.defineStage({
    name: 'stub',
    request: { needs: { upstream: required<UpstreamSnapshot>() } },
    return: { provides: { http: required<HttpResponseFact | null>(), [PIPELINE_CANARY_KEY]: optional<unknown>() } },
    execute: async () => withCanaryResponse({ http: null }, 'ollama-probes-canary'),
  });
  const entry = asEntry(space.compose('test:ollama-probes', {
    entry: { upstream: required<UpstreamSnapshot>() },
    exit: withCanaryExit({ http: required<HttpResponseFact | null>() }),
    stages: [ollamaActiveProbesStage],
    ending: terminal,
  }));
  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    upstream: toUpstreamSnapshot(cloudRecord()),
  }, { services: stubUpstreamServices() });
  const result = await call;
  host.abort(call).discard();
  host.close();
  await settle();
  assertEquals(result[PIPELINE_CANARY_KEY], 'ollama-probes-canary');
});

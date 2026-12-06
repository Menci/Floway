import { describe, expect, test } from 'vitest';

import { CREDIT_BALANCE as BALANCE_BODY, USAGE_TOTALS as USAGE_BODY } from './usage-fixture.ts';
import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaUpstreamPlugin } from '../src/index.ts';
import { readOllamaUpstreamState } from '../src/state.ts';
import {
  OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS,
  isOllamaUsageEnabled,
  refreshOllamaUsageProbe,
} from '../src/usage-probe.ts';
import { compile, createHostScope } from '@floway-dev/pipeline';
import { stubUpstreamModel, stubUpstreamServices, withMockedFetch } from '@floway-dev/test-utils';
import { directFetcher, toUpstreamSnapshot, type Fetcher, type UpstreamPipelineExitFacts, type UpstreamRecord, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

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

const withStateRepo = (state: unknown = null) => {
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

const callChat = async (
  record: UpstreamRecord,
  repo: UpstreamRuntimeRepo,
  onUsageProbe: (path: string) => void,
  chatStatus = 200,
): Promise<void> => {
  const compiled = compile(ollamaUpstreamPlugin.pipelines.openaiChatCompletions!);
  const pending: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: promise => {
      pending.push(promise);
    },
  });
  const fetcher: Fetcher = async url => {
    const path = new URL(url).pathname;
    if (path === '/api/usage' || path === '/api/balance') {
      onUsageProbe(path);
      return Response.json(path === '/api/usage' ? USAGE_BODY : BALANCE_BODY);
    }
    if (path === '/api/me') {
      return Response.json({ Plan: 'pro', Name: 'op', Email: 'op@example.com' });
    }
    if (chatStatus !== 200) {
      return new Response('{"error":"rate limited"}', { status: chatStatus, headers: { 'content-type': 'application/json' } });
    }
    return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  let call: Promise<UpstreamPipelineExitFacts<'openaiChatCompletions'>> | null = null;
  try {
    call = host.run(
      compiled,
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: stubUpstreamModel({ upstreamModelId: 'gpt-oss:120b' }),
        payload: { model: 'gpt-oss:120b', messages: [] },
      },
      { services: stubUpstreamServices({ fetcher: () => fetcher, repo }) },
    );
    const answer = await call;
    if (answer.outcome.kind === 'stream') {
      for await (const _item of host.openStream(answer.outcome.stream)) { /* drain */ }
    }
  } finally {
    if (call !== null) host.cancel(call);
    host.close();
  }
  const settled = await Promise.allSettled(pending);
  expect(settled.every(item => item.status === 'fulfilled')).toBe(true);
};

describe('Ollama usage probe', () => {
  test('a failed endpoint preserves both prior readings and records one refresh outcome', async () => {
    const failedPath = '/api/balance';
    const { config } = assertOllamaUpstreamRecord(cloudRecord());
    const stateRepo = withStateRepo();
    await withMockedFetch(
      request => Response.json(new URL(request.url).pathname === '/api/usage' ? USAGE_BODY : BALANCE_BODY),
      () => refreshOllamaUsageProbe(UPSTREAM_ID, config, directFetcher, stateRepo.repo),
    );
    const observed = stateRepo.read();
    expect(observed.usageProbe?.observation?.data.usage).toEqual(USAGE_BODY);
    expect(observed.usageProbe?.observation?.data.balance).toEqual(BALANCE_BODY);
    expect(stateRepo.writes).toHaveLength(1);
    expect(stateRepo.metrics.map(({ name, labels, value }) => [name, labels, value])).toEqual([
      ['balance.usd', { source: 'included' }, 18],
      ['allowance.usd', { source: 'included' }, 60],
      ['balance.usd', { source: 'purchased' }, 25],
      ['activity.cost_usd', { range: '7d' }, 3.25],
    ]);

    await withMockedFetch(
      request => new URL(request.url).pathname === failedPath
        ? new Response('invalid credentials', { status: 401 })
        : Response.json({ changed: true }),
      async () => {
        await expect(refreshOllamaUsageProbe(UPSTREAM_ID, config, directFetcher, stateRepo.repo)).rejects.toThrow();
      },
    );
    const after = stateRepo.read();
    expect(after.usageProbe?.observation).toEqual(observed.usageProbe?.observation);
    expect(after.usageProbe?.error).toBe(`Ollama ${failedPath} returned 401: invalid credentials`);
    expect(stateRepo.writes).toHaveLength(2);
    expect(stateRepo.metrics).toHaveLength(4);
  });

  test('usage is probed when the operator enabled it and a key is configured, and not otherwise', () => {
    const enabled = (config: Record<string, unknown>) =>
      isOllamaUsageEnabled(assertOllamaUpstreamRecord(cloudRecord({ config })).config);

    expect(enabled({ baseUrl: 'https://ollama.com', apiKey: 'k', cloudUsage: true })).toBe(true);
    expect(enabled({ baseUrl: 'https://ollama.example.com', apiKey: 'k', cloudUsage: true })).toBe(true);
    expect(enabled({ baseUrl: 'https://ollama.com', cloudUsage: true })).toBe(false);
    expect(enabled({ baseUrl: 'https://ollama.com', apiKey: 'k' })).toBe(false);
  });

  test('an inference call arms the probe via detach (including 429), and stored attempt time debounces the next one', async () => {
    const probes: string[] = [];
    await callChat(cloudRecord(), withStateRepo(null).repo, path => { probes.push(path); });
    expect(probes).toEqual(['/api/usage', '/api/balance']);

    const justProbed = { usageProbe: { attemptedAt: Date.now(), observation: null, error: null } };
    await callChat(cloudRecord(), withStateRepo(justProbed).repo, path => { probes.push(path); });
    expect(probes).toHaveLength(2);

    const stale = { usageProbe: { attemptedAt: Date.now() - OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS, observation: null, error: null } };
    await callChat(cloudRecord(), withStateRepo(stale).repo, path => { probes.push(path); }, 429);
    expect(probes).toEqual(['/api/usage', '/api/balance', '/api/usage', '/api/balance']);
  });

  test('anthropicMessagesCountTokens does not arm active probes', async () => {
    const compiled = compile(ollamaUpstreamPlugin.pipelines.anthropicMessagesCountTokens!);
    const pending: Promise<unknown>[] = [];
    const seenPaths: string[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: promise => {
        pending.push(promise);
      },
    });
    const call = host.run(
      compiled,
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(cloudRecord()),
        model: stubUpstreamModel({ upstreamModelId: 'gpt-oss:120b' }),
        payload: {
          body: { model: 'gpt-oss:120b', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
          anthropicBeta: [],
        },
      },
      {
        services: stubUpstreamServices({
          repo: withStateRepo(null).repo,
          fetcher: () => async url => {
            seenPaths.push(new URL(url).pathname);
            return Response.json({ input_tokens: 5 });
          },
        }),
      },
    );
    try {
      const answer = await call;
      expect(answer.outcome).toEqual({ kind: 'result', value: { input_tokens: 5 } });
      expect('usageModelKey' in answer).toBe(false);
    } finally {
      host.cancel(call);
      host.close();
    }
    await Promise.allSettled(pending);
    expect(seenPaths).toEqual(['/v1/messages/count_tokens']);
    expect(pending).toHaveLength(0);
  });
});

import { describe, expect, test } from 'vitest';

import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaPipelines } from '../src/pipelines/index.ts';
import { readOllamaUpstreamState } from '../src/state.ts';
import {
  OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS,
  isOllamaUsageEnabled,
  refreshOllamaUsageProbe,
} from '../src/usage-probe.ts';
import { CREDIT_BALANCE as BALANCE_BODY, USAGE_TOTALS as USAGE_BODY } from './usage-fixture.ts';
import { directFetcher, HttpTransportError, type Fetcher } from '@floway-dev/http';
import { runPipeline, withMockedFetch } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type HttpCaptureRequest,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices } from '@floway-dev/upstream/testing';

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
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const withStateRepo = (state: unknown = null, version = 1) => {
  let current = state;
  let currentVersion = version;
  const writes: unknown[] = [];
  const metrics: Array<{ name: string; labels: Record<string, string | number | boolean | null>; value: number; timestamp: number }> = [];
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async (_upstreamId, name, labels, value, timestamp) => {
      metrics.push({ name, labels: { ...labels }, value, timestamp });
    },
    upstreams: {
      getById: async () => ({ ...cloudRecord(), state: current, version: currentVersion }),
      saveState: async (_id, mutate) => {
        const next = mutate(current, currentVersion);
        if (next !== current) {
          current = next;
          writes.push(current);
        }
      },
    },
  };
  return {
    repo,
    read: () => readOllamaUpstreamState(current),
    writes,
    metrics,
    bumpVersion: (next: number) => { currentVersion = next; },
  };
};

const callChat = async (
  record: UpstreamRecord,
  repo: UpstreamRuntimeRepo,
  onUsageProbe: (path: string) => void,
  options: {
    readonly chatStatus?: number;
    readonly transportError?: Error;
    readonly version?: number;
    readonly capture?: (request: HttpCaptureRequest) => void;
  } = {},
) => {
  const chatStatus = options.chatStatus ?? 200;
  const fetcher: Fetcher = async url => {
    const path = new URL(url).pathname;
    if (path === '/api/usage' || path === '/api/balance') {
      onUsageProbe(path);
      return Response.json(path === '/api/usage' ? USAGE_BODY : BALANCE_BODY);
    }
    if (path === '/api/me') {
      return Response.json({ Plan: 'pro', Name: 'op', Email: 'op@example.com' });
    }
    if (options.transportError !== undefined) {
      throw options.transportError;
    }
    if (chatStatus !== 200) {
      return new Response('{"error":"upstream"}', { status: chatStatus, headers: { 'content-type': 'application/json' } });
    }
    return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const result = await runPipeline(
    ollamaPipelines.openaiChatCompletions,
    {
      upstream: toUpstreamSnapshot({ ...record, version: options.version ?? 1 }),
      model: stubUpstreamModel({ upstreamModelId: 'gpt-oss:120b' }),
      payload: { messages: [] },
    },
    stubUpstreamServices({
      http: {
        fetcher: () => fetcher,
        ...(options.capture === undefined
          ? {}
          : {
              capture: req => {
                options.capture!(req);
                return {
                  recordResponse: () => {},
                  recordChunk: () => {},
                  finish: () => {},
                  cancel: () => {},
                  fail: () => {},
                };
              },
            }),
      },
      repo,
    }),
    {
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value.body)) { /* drain */ }
        }
      },
    },
  );
  expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
  return result;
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
    expect(enabled({ baseUrl: 'https://ollama.com', apiKey: '   ', cloudUsage: true })).toBe(false);
    expect(enabled({ baseUrl: 'https://ollama.com', apiKey: 'k' })).toBe(false);
  });

  test('an inference call arms the probe via detach on 2xx and 429, debounces on attemptedAt, and isolates probes from HTTP capture', async () => {
    const probes: string[] = [];
    const capturedUrls: string[] = [];
    await callChat(cloudRecord(), withStateRepo(null).repo, path => { probes.push(path); }, {
      capture: req => { capturedUrls.push(req.url); },
    });
    expect(probes).toEqual(['/api/usage', '/api/balance']);
    expect(capturedUrls).toEqual(['https://ollama.com/v1/chat/completions']);

    const justProbed = { usageProbe: { attemptedAt: Date.now(), observation: null, error: null } };
    await callChat(cloudRecord(), withStateRepo(justProbed).repo, path => { probes.push(path); });
    expect(probes).toHaveLength(2);

    const stale = { usageProbe: { attemptedAt: Date.now() - OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS, observation: null, error: null } };
    await callChat(cloudRecord(), withStateRepo(stale).repo, path => { probes.push(path); }, { chatStatus: 429 });
    expect(probes).toEqual(['/api/usage', '/api/balance', '/api/usage', '/api/balance']);
  });

  test.each([400, 401, 404, 500])('non-429 error status %i does not arm cloud probes', async status => {
    const probes: string[] = [];
    const run = await callChat(cloudRecord(), withStateRepo(null).repo, path => { probes.push(path); }, { chatStatus: status });
    expect(probes).toEqual([]);
    expect(run.background).toHaveLength(0);
  });

  test('transport errors do not arm cloud probes', async () => {
    const probes: string[] = [];
    const run = await callChat(cloudRecord(), withStateRepo(null).repo, path => { probes.push(path); }, {
      transportError: new HttpTransportError(new Error('dial reset')),
    });
    expect(run.response.response.ok).toBe(false);
    if (!run.response.response.ok) {
      expect(run.response.response.error.kind).toBe('transport');
      if (run.response.response.error.kind === 'transport') {
        expect(run.response.response.error.head).toBeUndefined();
      }
    }
    expect(probes).toEqual([]);
    expect(run.background).toHaveLength(0);
  });

  test('CAS version fencing discards stale in-flight usage probe writes and metrics after reconfiguration', async () => {
    const { config } = assertOllamaUpstreamRecord(cloudRecord());
    const stateRepo = withStateRepo(null, 1);
    const fetcher: Fetcher = async url => {
      // Simulate operator reconfiguring the upstream while the probe is in flight.
      stateRepo.bumpVersion(2);
      return Response.json(new URL(url).pathname === '/api/usage' ? USAGE_BODY : BALANCE_BODY);
    };

    await refreshOllamaUsageProbe(UPSTREAM_ID, config, fetcher, stateRepo.repo, 1);
    expect(stateRepo.writes).toHaveLength(0);
    expect(stateRepo.read().usageProbe).toBeNull();
    expect(stateRepo.metrics).toHaveLength(0);
  });

  test('anthropicMessagesCountTokens does not arm active probes', async () => {
    const seenPaths: string[] = [];
    const run = await runPipeline(
      ollamaPipelines.anthropicMessagesCountTokens,
      {
        upstream: toUpstreamSnapshot({ ...cloudRecord(), version: 1 }),
        model: stubUpstreamModel({ upstreamModelId: 'gpt-oss:120b' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      stubUpstreamServices({
        repo: withStateRepo(null).repo,
        http: {
          fetcher: () => async url => {
            seenPaths.push(new URL(url).pathname);
            return Response.json({ input_tokens: 5 });
          },
        },
      }),
    );

    expect(run.response.response.ok).toBe(true);
    if (run.response.response.ok) {
      expect(run.response.response.value.body).toEqual({ input_tokens: 5 });
    }
    expect(seenPaths).toEqual(['/v1/messages/count_tokens']);
    expect(run.background).toHaveLength(0);
  });
});

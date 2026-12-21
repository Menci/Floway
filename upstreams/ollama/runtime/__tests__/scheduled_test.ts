import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ollamaUpstreamRegistration } from '../src/registration.ts';
import type { Fetcher } from '@floway-dev/http';
import type { UpstreamRecord } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';

const NOW = Date.parse('2026-10-11T12:00:00Z');

const usageBody = (amount = 3.5) => ({
  range: '7d',
  scope: 'self',
  from: '2026-10-04T00:00:00Z',
  until: '2026-10-11T12:00:00Z',
  totals: { request_count: 15, usage_usd: amount },
});

const balanceBody = (amount = 3.5) => ({
  included: {
    balance_usd: 60 - amount,
    allowance_usd: 60,
    period: { from: '2026-10-01T00:00:00Z', until: '2026-11-01T00:00:00Z' },
  },
  purchased: { balance_usd: 25 },
});

const buildOllamaRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'ollama',
  kind: 'ollama',
  name: 'ollama',
  enabled: true,
  usageRefreshIntervalMinutes: 5,
  sortOrder: 0,
  createdAt: '',
  updatedAt: '',
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 210,
  config: { baseUrl: 'https://ollama.com', apiKey: 'key', cloudUsage: true },
  state: null,
  ...overrides,
});

const createStatefulRepo = (initial: UpstreamRecord) => {
  let stored: UpstreamRecord & { version: number } = { ...initial, version: 1 };
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async id => (id === stored.id ? stored : null),
      saveState: async (id, mutate) => {
        if (id !== stored.id) return;
        const nextState = mutate(stored.state, stored.version);
        if (nextState !== stored.state) stored = { ...stored, state: nextState };
      },
    },
  });
  return {
    repo,
    current: () => stored,
  };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('runScheduledTask persists Ollama usage and balance probes and respects the refresh interval', async () => {
  const store = createStatefulRepo(buildOllamaRecord());
  const mockFetch = vi.fn<Fetcher>(async (url, init) => {
    expect(init.method ?? 'GET').toBe('GET');
    const path = new URL(url).pathname;
    if (path === '/api/usage') return Response.json(usageBody());
    if (path === '/api/balance') return Response.json(balanceBody());
    throw new Error(`Unexpected scheduled request ${url}`);
  });
  const options = { fetcher: async () => mockFetch, repo: store.repo };

  await ollamaUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(2);
  expect(store.current().state).toMatchObject({
    usageProbe: { observation: { fetchedAt: NOW, data: { usage: usageBody(), balance: balanceBody() } } },
  });

  await ollamaUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(2);

  vi.setSystemTime(NOW + 300_000);
  await ollamaUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(4);
});

test('local Ollama, opt-out, and disabled Ollama upstreams issue no scheduled probes', async () => {
  const mockFetch = vi.fn<Fetcher>();
  const options = { fetcher: async () => mockFetch, repo: stubUpstreamRuntimeRepo() };

  await ollamaUpstreamRegistration.runScheduledTask!(
    buildOllamaRecord({ config: { baseUrl: 'https://local.example', cloudUsage: false } }),
    options,
  );
  await ollamaUpstreamRegistration.runScheduledTask!(
    buildOllamaRecord({ usageRefreshIntervalMinutes: 0 }),
    options,
  );
  await ollamaUpstreamRegistration.runScheduledTask!(
    buildOllamaRecord({ enabled: false }),
    options,
  );

  expect(mockFetch).not.toHaveBeenCalled();
});

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { copilotUpstreamRegistration } from '../src/registration.ts';
import type { Fetcher } from '@floway-dev/http';
import type { UpstreamRecord } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';

const NOW = Date.parse('2026-10-11T12:00:00Z');

const buildCopilotRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'copilot',
  kind: 'copilot',
  name: 'copilot',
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
  config: {
    githubHost: 'github.com',
    githubToken: 'github',
    user: { login: 'tester', avatar_url: '', name: null, id: 1 },
  },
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
    update: (patch: Partial<UpstreamRecord>) => { stored = { ...stored, ...patch }; },
  };
};

const quotaResponse = () => Response.json({
  quota_snapshots: {
    premium_interactions: { entitlement: 300, quota_remaining: 200, percent_remaining: 200 / 3, unlimited: false },
  },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('runScheduledTask fetches Copilot quota on a GET probe and respects the refresh cadence', async () => {
  const store = createStatefulRepo(buildCopilotRecord());
  const mockFetch = vi.fn<Fetcher>(async (url, init) => {
    expect(init.method ?? 'GET').toBe('GET');
    expect(new URL(url).pathname).toBe('/copilot_internal/user');
    return quotaResponse();
  });
  const options = { fetcher: async () => mockFetch, repo: store.repo };

  await copilotUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(store.current().state).toMatchObject({ quotaSnapshot: { fetchedAt: NOW } });

  await copilotUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(1);

  vi.setSystemTime(NOW + 300_000);
  await copilotUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

test('opt-out and disabled Copilot upstreams issue no scheduled probes', async () => {
  const mockFetch = vi.fn<Fetcher>();
  const repo = stubUpstreamRuntimeRepo();
  const options = { fetcher: async () => mockFetch, repo };

  await copilotUpstreamRegistration.runScheduledTask!(
    buildCopilotRecord({ id: 'opt-out', usageRefreshIntervalMinutes: 0 }),
    options,
  );
  await copilotUpstreamRegistration.runScheduledTask!(
    buildCopilotRecord({ id: 'disabled', enabled: false }),
    options,
  );

  expect(mockFetch).not.toHaveBeenCalled();
});

test('configured minutes control Copilot polling using existing usage observations', async () => {
  const store = createStatefulRepo(buildCopilotRecord({ usageRefreshIntervalMinutes: 15 }));
  const mockFetch = vi.fn<Fetcher>(async () => quotaResponse());
  const options = { fetcher: async () => mockFetch, repo: store.repo };

  await copilotUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(1);

  vi.setSystemTime(NOW + 60_000);
  await copilotUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(1);

  store.update({ usageRefreshIntervalMinutes: 1 });
  await copilotUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(2);

  store.update({ usageRefreshIntervalMinutes: 15 });
  vi.setSystemTime(NOW + 15 * 60_000);
  await copilotUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(2);

  vi.setSystemTime(NOW + 16 * 60_000);
  await copilotUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(3);

  store.update({ usageRefreshIntervalMinutes: 0 });
  vi.setSystemTime(NOW + 24 * 60 * 60_000);
  await copilotUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

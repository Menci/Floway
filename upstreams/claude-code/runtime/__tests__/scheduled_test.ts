import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { claudeCodeUpstreamRegistration } from '../src/registration.ts';
import type { Fetcher } from '@floway-dev/http';
import type { UpstreamRecord } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';

const NOW = Date.parse('2026-10-11T12:00:00Z');
const ACCESS = { token: 'access', expiresAt: NOW + 86_400_000, refreshedAt: new Date(NOW).toISOString() };

const buildClaudeCodeRecord = (opts: {
  setupToken?: boolean;
  overrides?: Partial<UpstreamRecord>;
} = {}): UpstreamRecord => ({
  id: 'claude',
  kind: 'claude-code',
  name: 'claude',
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
    accounts: [{
      email: 'test@example.com',
      accountUuid: 'account',
      organizationUuid: null,
      subscriptionType: 'max',
      rateLimitTier: null,
    }],
  },
  state: {
    accounts: [{
      accountUuid: 'account',
      tokenKind: opts.setupToken ? 'setup-token' : 'oauth',
      refreshToken: opts.setupToken ? null : 'refresh',
      state: 'active',
      stateUpdatedAt: new Date(NOW).toISOString(),
      accessToken: ACCESS,
      quotaSnapshot: null,
      usageProbeSnapshot: null,
    }],
  },
  ...opts.overrides,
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

test('runScheduledTask persists Claude Code usage probes and respects the refresh interval', async () => {
  const store = createStatefulRepo(buildClaudeCodeRecord());
  const mockFetch = vi.fn<Fetcher>(async (url, init) => {
    expect(init.method ?? 'GET').toBe('GET');
    expect(new URL(url).pathname).toBe('/api/oauth/usage');
    return Response.json({ five_hour: { utilization: 10, resets_at: new Date(NOW + 60_000).toISOString() } });
  });
  const options = { fetcher: async () => mockFetch, repo: store.repo };

  await claudeCodeUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(store.current().state).toMatchObject({
    accounts: [{ usageProbeSnapshot: { fetchedAt: NOW, data: { five_hour: { utilization: 10 } } } }],
  });

  await claudeCodeUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(1);

  vi.setSystemTime(NOW + 300_000);
  await claudeCodeUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

test('setup-token, opt-out, and disabled Claude Code upstreams issue no scheduled probes', async () => {
  const mockFetch = vi.fn<Fetcher>();
  const options = { fetcher: async () => mockFetch, repo: stubUpstreamRuntimeRepo() };

  await claudeCodeUpstreamRegistration.runScheduledTask!(
    buildClaudeCodeRecord({ setupToken: true }),
    options,
  );
  await claudeCodeUpstreamRegistration.runScheduledTask!(
    buildClaudeCodeRecord({ overrides: { usageRefreshIntervalMinutes: 0 } }),
    options,
  );
  await claudeCodeUpstreamRegistration.runScheduledTask!(
    buildClaudeCodeRecord({ overrides: { enabled: false } }),
    options,
  );

  expect(mockFetch).not.toHaveBeenCalled();
});

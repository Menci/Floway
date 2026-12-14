import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { chatgptUpstreamRegistration } from '../src/registration.ts';
import { createUpstreamStateRepoStub } from './upstream-state-repo.ts';
import type { Fetcher } from '@floway-dev/http';
import type { UpstreamRecord } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';

const NOW = Date.parse('2026-10-11T12:00:00Z');
const ACCESS = { token: 'access', expiresAt: NOW + 86_400_000, refreshedAt: new Date(NOW).toISOString() };

const buildChatGPTRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'chatgpt',
  kind: 'chatgpt',
  name: 'chatgpt',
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
    accounts: [{ email: 'test@example.com', chatgptAccountId: 'account', chatgptUserId: null, planType: 'plus' }],
  },
  state: {
    accounts: [{
      chatgptAccountId: 'account',
      refresh_token: null,
      state: 'active',
      state_updated_at: new Date(NOW).toISOString(),
      openaiDeviceId: '11111111-2222-4333-8444-555555555555',
      accessToken: ACCESS,
      quotaSnapshot: null,
    }],
  },
  ...overrides,
});

const createStatefulRepo = (initial: UpstreamRecord) => {
  let stored = initial;
  const upstreams = createUpstreamStateRepoStub(
    () => stored,
    state => { stored = { ...stored, state }; },
  );
  return {
    repo: stubUpstreamRuntimeRepo({ upstreams }),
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

test('runScheduledTask persists ChatGPT usage buckets and respects the refresh interval', async () => {
  const store = createStatefulRepo(buildChatGPTRecord());
  const mockFetch = vi.fn<Fetcher>(async (url, init) => {
    expect(init.method ?? 'GET').toBe('GET');
    expect(new URL(url).pathname).toBe('/backend-api/wham/usage');
    expect(new Headers(init.headers).get('chatgpt-account-id')).toBe('account');
    return Response.json({
      plan_type: 'plus',
      rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18_000, reset_at: NOW / 1000 + 60 } },
      additional_rate_limits: [{
        metered_feature: 'images',
        rate_limit: { secondary_window: { used_percent: 50, limit_window_seconds: 604_800, reset_at: NOW / 1000 + 600 } },
      }],
    });
  });
  const options = { fetcher: async () => mockFetch, repo: store.repo };

  await chatgptUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(store.current().state).toMatchObject({
    accounts: [{
      quotaSnapshot: {
        codex: { data: { primary_used_percent: 25, primary_window_minutes: 300 } },
        images: { data: { secondary_used_percent: 50, secondary_window_minutes: 10080 } },
      },
    }],
  });

  await chatgptUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(1);

  vi.setSystemTime(NOW + 300_000);
  await chatgptUpstreamRegistration.runScheduledTask!(store.current(), options);
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

test('a usage endpoint auth failure preserves ChatGPT inference credential health', async () => {
  const store = createStatefulRepo(buildChatGPTRecord());
  const mockFetch = vi.fn<Fetcher>(async () => new Response('usage scope denied', { status: 403 }));
  const options = { fetcher: async () => mockFetch, repo: store.repo };

  await expect(chatgptUpstreamRegistration.runScheduledTask!(store.current(), options)).rejects.toThrow();
  expect(store.current().state).toMatchObject({ accounts: [{ state: 'active' }] });
});

test('opt-out, disabled, and inactive ChatGPT upstreams issue no scheduled probes', async () => {
  const mockFetch = vi.fn<Fetcher>();
  const options = { fetcher: async () => mockFetch, repo: stubUpstreamRuntimeRepo() };

  await chatgptUpstreamRegistration.runScheduledTask!(
    buildChatGPTRecord({ usageRefreshIntervalMinutes: 0 }),
    options,
  );
  await chatgptUpstreamRegistration.runScheduledTask!(
    buildChatGPTRecord({ enabled: false }),
    options,
  );
  await chatgptUpstreamRegistration.runScheduledTask!(
    buildChatGPTRecord({
      state: {
        accounts: [{
          chatgptAccountId: 'account',
          refresh_token: null,
          state: 'refresh_failed',
          state_updated_at: new Date(NOW).toISOString(),
          openaiDeviceId: '11111111-2222-4333-8444-555555555555',
          accessToken: null,
          quotaSnapshot: null,
        }],
      },
    }),
    options,
  );

  expect(mockFetch).not.toHaveBeenCalled();
});

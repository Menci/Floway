import { afterEach, describe, expect, test, vi } from 'vitest';

import { getCopilotCatalogToken } from '../src/auth.ts';
import { fetchCopilotModels } from '../src/fetch-models.ts';
import { clearInProcessCopilotTokenCache } from '../src/index.ts';
import { readCopilotUpstreamState } from '../src/state.ts';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import { directFetcher, initUpstreamRuntimeRepo, type Fetcher, type UpstreamRecord } from '@floway-dev/upstream';

const UPSTREAM_ID = 'up_copilot_test';
const TOKEN_BASE_URL = 'https://api.individual.githubcopilot.com';

const tokenResponse = (): Response => jsonResponse({
  token: 'tok-test',
  expires_at: 4_102_444_800,
  refresh_in: 1800,
  endpoints: { api: TOKEN_BASE_URL },
});

const installRepoAndClearCache = (): void => {
  let state: unknown = null;
  const stub: UpstreamRecord = {
    id: UPSTREAM_ID,
    kind: 'copilot',
    name: 'auth-test',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-03-15T00:00:00.000Z',
    updatedAt: '2026-03-15T00:00:00.000Z',
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: { githubHost: 'github.com', githubToken: 'ghu_test', user: { id: 1, login: 't', name: null, avatar_url: '' } },
  };
  initUpstreamRuntimeRepo(() => ({
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...stub, state, version: 1 }),
      saveState: async (_id, mutate) => {
        state = mutate(state, 1);
      },
    },
  }));
  clearInProcessCopilotTokenCache();
};

const runCatalogTokenExchange = async (fetcher: Fetcher, signal?: AbortSignal) => {
  installRepoAndClearCache();
  return await getCopilotCatalogToken(
    { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_test' },
    fetcher,
    signal === undefined ? {} : { signal },
  );
};

describe('Copilot token exchange retries', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('makes four attempts after exact 1s, 2s, and 4s delays', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let tokenAttempts = 0;
    const fetcher: Fetcher = async url => {
      if (new URL(url).pathname !== '/copilot_internal/v2/token') return jsonResponse({});
      tokenAttempts++;
      if (tokenAttempts < 4) throw new Error(`transient ${tokenAttempts}`);
      return tokenResponse();
    };

    const result = runCatalogTokenExchange(fetcher);
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenAttempts).toBe(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(tokenAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tokenAttempts).toBe(2);

    await vi.advanceTimersByTimeAsync(1999);
    expect(tokenAttempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(tokenAttempts).toBe(3);

    await vi.advanceTimersByTimeAsync(3999);
    expect(tokenAttempts).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ token: 'tok-test' });
    expect(tokenAttempts).toBe(4);
  });

  test('retries a non-Error rejection and finally preserves the original value', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reason = 'proxy rejected';
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      throw reason;
    };

    const rejection = expect(runCatalogTokenExchange(fetcher)).rejects.toBe(reason);
    await vi.runAllTimersAsync();
    await rejection;
    expect(tokenAttempts).toBe(4);
  });

  test('treats a terminal HTTP error as fatal on the first attempt', async () => {
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      return new Response('status 429', { status: 429 });
    };

    await expect(runCatalogTokenExchange(fetcher)).rejects.toMatchObject({
      name: 'CopilotTokenFetchError',
      status: 429,
      body: 'status 429',
    });
    expect(tokenAttempts).toBe(1);
  });

  test('preserves an AbortError thrown by the token fetcher without retrying', async () => {
    const reason = new DOMException('fetch cancelled', 'AbortError');
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      throw reason;
    };

    await expect(runCatalogTokenExchange(fetcher)).rejects.toBe(reason);
    expect(tokenAttempts).toBe(1);
  });

  test('preserves a signal reason when cancelled during backoff', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    const reason = new DOMException('cancelled during backoff', 'AbortError');
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      throw new Error('transient');
    };

    const result = runCatalogTokenExchange(fetcher, controller.signal);
    const rejection = expect(result).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenAttempts).toBe(1);
    controller.abort(reason);
    await rejection;
    expect(tokenAttempts).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

test('fetchCopilotModels exchanges a GHE credential on the tenant API and still follows token endpoints.api', async () => {
  installRepoAndClearCache();
  const observed: string[] = [];
  await withMockedFetch(
    async request => {
      observed.push(request.url);
      const url = new URL(request.url);
      if (url.pathname === '/copilot_internal/v2/token') {
        return jsonResponse({
          token: 'tok-ghe',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_in: 1800,
          endpoints: { api: 'https://api.business.githubcopilot.com' },
        });
      }
      return jsonResponse({ object: 'list', data: [] });
    },
    async () => {
      await fetchCopilotModels(
        { id: UPSTREAM_ID, githubHost: 'octocorp.ghe.com', githubToken: 'ghu_ghe' },
        directFetcher,
      );
    },
  );

  assertEquals(observed, [
    'https://api.octocorp.ghe.com/copilot_internal/v2/token',
    'https://api.business.githubcopilot.com/models',
  ]);
});

test('fetchCopilotModels reads a still-valid Copilot token from state_json instead of refreshing', async () => {
  installRepoAndClearCache();
  let tokenFetches = 0;
  let upstreamFetches = 0;
  let authHeader: string | null = null;
  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.pathname === '/copilot_internal/v2/token') {
        tokenFetches++;
        return jsonResponse({
          token: 'tok-persisted',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_in: 1800,
          endpoints: { api: TOKEN_BASE_URL },
        });
      }
      upstreamFetches++;
      authHeader = request.headers.get('authorization');
      return jsonResponse({ object: 'list', data: [] });
    },
    async () => {
      const args = [
        { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_test' },
        directFetcher,
      ] as const;
      await fetchCopilotModels(...args);
      clearInProcessCopilotTokenCache();
      await fetchCopilotModels(...args);
    },
  );

  assertEquals(tokenFetches, 1);
  assertEquals(upstreamFetches, 2);
  assertEquals(authHeader, 'Bearer tok-persisted');
});

test('fetchCopilotModels persists a minted token even when the row changed during the exchange', async () => {
  let state: unknown = { knownModels: null, copilotToken: null, quotaSnapshot: null };
  let exchanged = false;
  const stub: UpstreamRecord = {
    id: UPSTREAM_ID,
    kind: 'copilot',
    name: 'auth-test',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-03-15T00:00:00.000Z',
    updatedAt: '2026-03-15T00:00:00.000Z',
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: { githubHost: 'github.com', githubToken: 'ghu_test', user: { id: 1, login: 't', name: null, avatar_url: '' } },
  };
  initUpstreamRuntimeRepo(() => ({
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...stub, state, version: 1 }),
      saveState: async (_id, mutate) => {
        state = mutate(state, 1);
      },
    },
  }));
  clearInProcessCopilotTokenCache();

  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.pathname === '/copilot_internal/v2/token') {
        exchanged = true;
        state = {
          knownModels: null,
          copilotToken: null,
          quotaSnapshot: { fetchedAt: 1, data: { observed_at: '2026-08-01T00:00:00.000Z', reset_at: null, quotas: {} } },
        };
        return jsonResponse({
          token: 'tok-test',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_in: 1800,
          endpoints: { api: TOKEN_BASE_URL },
        });
      }
      return jsonResponse({ object: 'list', data: [] });
    },
    async () => {
      await fetchCopilotModels(
        { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_test' },
        directFetcher,
      );
    },
  );

  assertEquals(exchanged, true);
  const persisted = readCopilotUpstreamState(state);
  assertEquals(persisted.copilotToken?.token, 'tok-test');
  assertEquals(persisted.quotaSnapshot?.fetchedAt, 1);
});

test('getCopilotCatalogToken skips state hydration, cache writes, and saveState when stored credentials rotated', async () => {
  const rotatedToken = 'tok-live-rotated-account';
  let currentState: unknown = {
    knownModels: null,
    copilotToken: {
      token: rotatedToken,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      baseUrl: TOKEN_BASE_URL,
    },
    quotaSnapshot: null,
  };
  const liveRecord: UpstreamRecord = {
    id: UPSTREAM_ID,
    kind: 'copilot',
    name: 'auth-test',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-03-15T00:00:00.000Z',
    updatedAt: '2026-03-15T00:00:00.000Z',
    state: currentState,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: { githubHost: 'github.com', githubToken: 'ghu_new_rotated_pat', user: { id: 2, login: 'new', name: null, avatar_url: '' } },
  };
  const saveState = vi.fn(async (_id: string, mutate: (state: unknown, version: number) => unknown) => {
    currentState = mutate(currentState, 2);
  });
  const tokenCache = new Map();
  const repo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...liveRecord, state: currentState, version: 2 }),
      saveState,
    },
  };

  let exchangedAuthHeader = '';
  const staleEntry = await getCopilotCatalogToken(
    { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_old_pat' },
    async (_url, init) => {
      exchangedAuthHeader = new Headers(init.headers).get('authorization') ?? '';
      return jsonResponse({
        token: 'tok-from-old-pat',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        endpoints: { api: 'https://api.old.githubcopilot.com' },
      });
    },
    { repo, tokenCache },
  );

  expect(staleEntry.token).toBe('tok-from-old-pat');
  expect(exchangedAuthHeader).toBe('token ghu_old_pat');
  expect(saveState).not.toHaveBeenCalled();
  expect(tokenCache.size).toBe(0);
  expect(readCopilotUpstreamState(currentState).copilotToken?.token).toBe(rotatedToken);
});

test('getCopilotCatalogToken skips persisting a minted token when the upstream row version advanced mid-exchange', async () => {
  let version = 1;
  let currentState: unknown = { knownModels: null, copilotToken: null, quotaSnapshot: null };
  const stub: UpstreamRecord = {
    id: UPSTREAM_ID,
    kind: 'copilot',
    name: 'auth-test',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-03-15T00:00:00.000Z',
    updatedAt: '2026-03-15T00:00:00.000Z',
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: { githubHost: 'github.com', githubToken: 'ghu_test', user: { id: 1, login: 't', name: null, avatar_url: '' } },
  };
  const saveState = vi.fn(async (_id: string, mutate: (state: unknown, currentVersion: number) => unknown) => {
    currentState = mutate(currentState, version);
  });
  const repo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...stub, state: currentState, version }),
      saveState,
    },
  };

  const entry = await getCopilotCatalogToken(
    { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_test' },
    async () => {
      version = 2;
      return tokenResponse();
    },
    { repo, tokenCache: new Map() },
  );

  expect(entry.token).toBe('tok-test');
  expect(saveState).toHaveBeenCalledTimes(1);
  expect(readCopilotUpstreamState(currentState).copilotToken).toBeNull();
});

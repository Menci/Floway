import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  acquireCopilotToken,
  buildCopilotHeaders,
  buildCopilotModelAccessHeaders,
  CLAUDE_AGENT_USER_AGENT,
  exchangeCopilotToken,
  githubHeaders,
  githubUserHeaders,
  type CopilotAuth,
} from '../src/auth.ts';
import { clearInProcessCopilotTokenCache } from '../src/index.ts';
import type { CopilotUpstreamState } from '../src/state.ts';
import { directFetcher, type Fetcher } from '@floway-dev/http';
import { getHeader, hasHeader, isSecret, unwrapSecret } from '@floway-dev/pipeline';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';

const UPSTREAM_ID = 'up_copilot_test';
const TOKEN_BASE_URL = 'https://api.individual.githubcopilot.com';

const defaultAuth = (overrides: Partial<CopilotAuth> = {}): CopilotAuth => ({
  id: UPSTREAM_ID,
  version: 1,
  githubHost: 'github.com',
  githubToken: 'ghu_test',
  ...overrides,
});

const tokenResponse = (token = 'tok-test', baseUrl = TOKEN_BASE_URL): Response => jsonResponse({
  token,
  expires_at: 4_102_444_800,
  refresh_in: 1800,
  endpoints: { api: baseUrl },
});

const createRepoAndClearCache = (initialVersion = 1): {
  repo: UpstreamRuntimeRepo;
  setVersion: (version: number) => void;
  setState: (next: unknown) => void;
  getState: () => unknown;
} => {
  let state: unknown = null;
  let version = initialVersion;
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
    optionOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: { githubHost: 'github.com', githubToken: 'ghu_test', user: { id: 1, login: 't', name: null, avatar_url: '' } },
  };
  clearInProcessCopilotTokenCache();
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async () => ({ ...stub, state, version }),
      saveState: async (_id, mutate) => {
        state = mutate(state, version);
      },
    },
  });
  return {
    repo,
    setVersion: next => { version = next; },
    setState: next => { state = next; },
    getState: () => state,
  };
};

describe('Copilot token exchange retries and validation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('makes four attempts after exact 1s, 2s, and 4s delays on transient errors', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { repo } = createRepoAndClearCache();
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      if (tokenAttempts < 4) throw new Error(`transient ${tokenAttempts}`);
      return tokenResponse();
    };

    const result = acquireCopilotToken(defaultAuth(), fetcher, repo);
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
    await expect(result).resolves.toMatchObject({ token: { token: 'tok-test', baseUrl: TOKEN_BASE_URL }, freshlyMinted: true });
    expect(tokenAttempts).toBe(4);
  });

  test('retries HTTP 5xx up to three times before failing', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { repo } = createRepoAndClearCache();
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      if (tokenAttempts < 3) return new Response('upstream unavailable', { status: 503 });
      return tokenResponse();
    };

    const result = acquireCopilotToken(defaultAuth(), fetcher, repo);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ token: { token: 'tok-test' }, freshlyMinted: true });
    expect(tokenAttempts).toBe(3);
  });

  test.each([400, 401, 403, 404, 429])('stops immediately on HTTP %i without retrying', async status => {
    const { repo } = createRepoAndClearCache();
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      return new Response(`status ${status}`, { status });
    };

    await expect(acquireCopilotToken(defaultAuth(), fetcher, repo)).rejects.toMatchObject({
      name: 'CopilotTokenFetchError',
      status,
      bodyText: `status ${status}`,
    });
    expect(tokenAttempts).toBe(1);
  });

  test('stops without retrying on caller signal abort, but retries a stray AbortError when signal is not aborted', async () => {
    const { repo } = createRepoAndClearCache();
    const controller = new AbortController();
    const reason = new DOMException('fetch cancelled', 'AbortError');
    let tokenAttempts = 0;
    const abortingFetcher: Fetcher = async () => {
      tokenAttempts++;
      controller.abort(reason);
      throw reason;
    };

    await expect(acquireCopilotToken(defaultAuth(), abortingFetcher, repo, { signal: controller.signal })).rejects.toBe(reason);
    expect(tokenAttempts).toBe(1);

    // When signal.aborted is false, a stray AbortError is not treated as caller abort and retries.
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const strayAbort = new DOMException('upstream timeout', 'AbortError');
    let strayAttempts = 0;
    const retryingFetcher: Fetcher = async () => {
      strayAttempts++;
      if (strayAttempts === 1) throw strayAbort;
      return tokenResponse('tok-after-stray-abort');
    };
    const retryPromise = acquireCopilotToken(defaultAuth(), retryingFetcher, repo, { signal: new AbortController().signal });
    await vi.runAllTimersAsync();
    const recovered = await retryPromise;
    expect(strayAttempts).toBe(2);
    expect(recovered.token.token).toBe('tok-after-stray-abort');
  });

  test('preserves a signal reason when cancelled during backoff', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { repo } = createRepoAndClearCache();
    const controller = new AbortController();
    const reason = new DOMException('cancelled during backoff', 'AbortError');
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      throw new Error('transient');
    };

    const result = acquireCopilotToken(defaultAuth(), fetcher, repo, { signal: controller.signal });
    const rejection = expect(result).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenAttempts).toBe(1);
    controller.abort(reason);
    await rejection;
    expect(tokenAttempts).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('validates non-empty githubToken and /v2/token JSON fields without retrying', async () => {
    const { repo } = createRepoAndClearCache();
    await expect(exchangeCopilotToken('github.com', '   ', async () => tokenResponse())).rejects.toThrow('githubToken');

    let attempts = 0;
    const invalidBodies = [
      { expires_at: 4_102_444_800, endpoints: { api: TOKEN_BASE_URL } },
      { token: 'tok', expires_at: 'bad', endpoints: { api: TOKEN_BASE_URL } },
      { token: 'tok', expires_at: 4_102_444_800, endpoints: {} },
    ];
    for (const payload of invalidBodies) {
      attempts = 0;
      await expect(
        acquireCopilotToken(
          defaultAuth(),
          async () => {
            attempts++;
            return jsonResponse(payload);
          },
          repo,
        ),
      ).rejects.toThrow();
      expect(attempts).toBe(1);
    }
  });
});

test('acquireCopilotToken exchanges a GHE credential on the tenant API and returns endpoints.api', async () => {
  const { repo } = createRepoAndClearCache();
  const observed: string[] = [];
  let entryBaseUrl = '';
  await withMockedFetch(
    async request => {
      observed.push(request.url);
      return tokenResponse('tok-ghe', 'https://api.business.githubcopilot.com');
    },
    async () => {
      const { token: entry } = await acquireCopilotToken(
        defaultAuth({ githubHost: 'octocorp.ghe.com', githubToken: 'ghu_ghe' }),
        directFetcher,
        repo,
      );
      entryBaseUrl = entry.baseUrl;
    },
  );

  assertEquals(observed, ['https://api.octocorp.ghe.com/copilot_internal/v2/token']);
  assertEquals(entryBaseUrl, 'https://api.business.githubcopilot.com');
});

test('acquireCopilotToken fences L1 cache by (upstream.id, upstream.version) and hydrates L2 state_json', async () => {
  const { repo, setVersion, setState } = createRepoAndClearCache(1);
  let tokenFetches = 0;
  const fetcher: Fetcher = async () => {
    tokenFetches++;
    return tokenResponse(`tok-${tokenFetches}`);
  };

  const first = await acquireCopilotToken(defaultAuth({ version: 1 }), fetcher, repo);
  // L1 hit for the same (id, version).
  const second = await acquireCopilotToken(defaultAuth({ version: 1 }), fetcher, repo);
  assertEquals(first.token.token, 'tok-1');
  assertEquals(second.token.token, 'tok-1');
  assertEquals(tokenFetches, 1);

  // Drop L1 -> hydrates from persisted state_json without minting again.
  clearInProcessCopilotTokenCache();
  const third = await acquireCopilotToken(defaultAuth({ version: 1 }), fetcher, repo);
  assertEquals(third.token.token, 'tok-1');
  assertEquals(tokenFetches, 1);

  // Version bump (with L1 still warm for v1) invalidates L1 and mints fresh token for v2.
  setVersion(2);
  setState(null);
  const fourth = await acquireCopilotToken(defaultAuth({ version: 2 }), fetcher, repo);
  assertEquals(fourth.token.token, 'tok-2');
  assertEquals(tokenFetches, 2);
});

test('acquireCopilotToken persists a minted token even when sibling state changed during the exchange', async () => {
  const { repo, setState, getState } = createRepoAndClearCache();
  setState({ knownModels: null, copilotToken: null, quotaSnapshot: null, seat: null });
  let exchanged = false;

  await acquireCopilotToken(
    defaultAuth(),
    async () => {
      exchanged = true;
      setState({
        knownModels: null,
        copilotToken: null,
        quotaSnapshot: { fetchedAt: 1, data: { observed_at: '2026-08-01T00:00:00.000Z', reset_at: null, quotas: {} } },
        seat: null,
      });
      return tokenResponse('tok-concurrent');
    },
    repo,
  );

  assertEquals(exchanged, true);
  const persisted = getState() as CopilotUpstreamState;
  assertEquals(persisted.copilotToken?.token, 'tok-concurrent');
  assertEquals(persisted.quotaSnapshot?.fetchedAt, 1);
});

test('buildCopilotHeaders wraps Bearer token in Secret and builds exact identity headers without delete sentinels', () => {
  const standard = buildCopilotHeaders('secret-copilot-token', {
    interactionType: 'conversation-compaction',
    extraHeaders: [['x-initiator', 'agent']],
  });
  const auth = standard.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  expect(isSecret(auth)).toBe(true);
  expect(unwrapSecret(auth!)).toBe('Bearer secret-copilot-token');
  expect(getHeader(standard, 'copilot-integration-id')).toBe('vscode-chat');
  expect(getHeader(standard, 'x-interaction-type')).toBe('conversation-compaction');
  expect(getHeader(standard, 'openai-intent')).toBe('conversation-agent');
  expect(getHeader(standard, 'x-initiator')).toBe('agent');

  const claudeProxy = buildCopilotHeaders('secret-copilot-token', {
    identity: 'claude-code-proxy',
    interactionType: 'conversation-compaction',
    extraHeaders: [['x-initiator', 'agent']],
  });
  expect(hasHeader(claudeProxy, 'copilot-integration-id')).toBe(false);
  expect(getHeader(claudeProxy, 'user-agent')).toBe(CLAUDE_AGENT_USER_AGENT);
  expect(getHeader(claudeProxy, 'openai-intent')).toBe('messages-proxy');
  expect(getHeader(claudeProxy, 'x-interaction-type')).toBe('messages-proxy');

  const modelAccess = new Headers(buildCopilotModelAccessHeaders('secret-copilot-token'));
  expect(modelAccess.get('authorization')).toBe('Bearer secret-copilot-token');
  expect(modelAccess.get('openai-intent')).toBe('model-access');
  expect(modelAccess.get('x-interaction-type')).toBe('model-access');
  expect(modelAccess.get('content-type')).toBeNull();
});

test('githubHeaders and githubUserHeaders use distinct API version dates for Copilot management vs GitHub REST', () => {
  expect(githubHeaders('gho_test')).toMatchObject({
    authorization: 'token gho_test',
    'x-github-api-version': '2025-04-01',
  });
  expect(githubUserHeaders('gho_test')).toMatchObject({
    accept: 'application/vnd.github+json',
    authorization: 'token gho_test',
    'x-github-api-version': '2022-11-28',
  });
});

import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  buildCopilotHeaders,
  buildCopilotModelAccessHeaders,
  CLAUDE_AGENT_USER_AGENT,
  exchangeCopilotToken,
  getCopilotToken,
  resolveCopilotToken,
  type CopilotAuth,
} from '../src/auth.ts';
import { clearInProcessCopilotTokenCache } from '../src/index.ts';
import type { CopilotUpstreamState } from '../src/state.ts';
import { directFetcher, HttpTransportError, type Fetcher } from '@floway-dev/http';
import { getHeader, hasHeader, isSecret } from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import {
  assertEquals,
  jsonResponse,
  stubUpstreamRuntimeRepo,
  withMockedFetch,
} from '@floway-dev/test-utils';
import type { UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';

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
    flagOverrides: {},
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

    const result = getCopilotToken(defaultAuth(), fetcher, repo, undefined);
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
    await expect(result).resolves.toMatchObject({ token: 'tok-test', baseUrl: TOKEN_BASE_URL });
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

    const result = getCopilotToken(defaultAuth(), fetcher, repo, undefined);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ token: 'tok-test' });
    expect(tokenAttempts).toBe(3);
  });

  test.each([400, 401, 403, 404, 429])('stops immediately on HTTP %i without retrying', async status => {
    const { repo } = createRepoAndClearCache();
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      return new Response(`status ${status}`, { status });
    };

    await expect(getCopilotToken(defaultAuth(), fetcher, repo, undefined)).rejects.toMatchObject({
      name: 'CopilotTokenFetchError',
      status,
      bodyText: `status ${status}`,
    });
    expect(tokenAttempts).toBe(1);
  });

  test('preserves an AbortError thrown by the token fetcher without retrying', async () => {
    const { repo } = createRepoAndClearCache();
    const reason = new DOMException('fetch cancelled', 'AbortError');
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      throw reason;
    };

    await expect(getCopilotToken(defaultAuth(), fetcher, repo, undefined)).rejects.toBe(reason);
    expect(tokenAttempts).toBe(1);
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

    const result = getCopilotToken(defaultAuth(), fetcher, repo, controller.signal);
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
        getCopilotToken(
          defaultAuth(),
          async () => {
            attempts++;
            return jsonResponse(payload);
          },
          repo,
          undefined,
        ),
      ).rejects.toThrow();
      expect(attempts).toBe(1);
    }
  });
});

test('getCopilotToken exchanges a GHE credential on the tenant API and returns endpoints.api', async () => {
  const { repo } = createRepoAndClearCache();
  const observed: string[] = [];
  let entryBaseUrl = '';
  await withMockedFetch(
    async request => {
      observed.push(request.url);
      return tokenResponse('tok-ghe', 'https://api.business.githubcopilot.com');
    },
    async () => {
      const entry = await getCopilotToken(
        defaultAuth({ githubHost: 'octocorp.ghe.com', githubToken: 'ghu_ghe' }),
        directFetcher,
        repo,
        undefined,
      );
      entryBaseUrl = entry.baseUrl;
    },
  );

  assertEquals(observed, ['https://api.octocorp.ghe.com/copilot_internal/v2/token']);
  assertEquals(entryBaseUrl, 'https://api.business.githubcopilot.com');
});

test('getCopilotToken fences L1 cache by (upstream.id, upstream.version) and hydrates L2 state_json', async () => {
  const { repo, setVersion, setState } = createRepoAndClearCache(1);
  let tokenFetches = 0;
  const fetcher: Fetcher = async () => {
    tokenFetches++;
    return tokenResponse(`tok-${tokenFetches}`);
  };

  const first = await getCopilotToken(defaultAuth({ version: 1 }), fetcher, repo, undefined);
  // L1 hit for the same (id, version).
  const second = await getCopilotToken(defaultAuth({ version: 1 }), fetcher, repo, undefined);
  assertEquals(first.token, 'tok-1');
  assertEquals(second.token, 'tok-1');
  assertEquals(tokenFetches, 1);

  // Drop L1 -> hydrates from persisted state_json without minting again.
  clearInProcessCopilotTokenCache();
  const third = await getCopilotToken(defaultAuth({ version: 1 }), fetcher, repo, undefined);
  assertEquals(third.token, 'tok-1');
  assertEquals(tokenFetches, 1);

  // Version bump (with L1 still warm for v1) invalidates L1 and mints fresh token for v2.
  setVersion(2);
  setState(null);
  const fourth = await getCopilotToken(defaultAuth({ version: 2 }), fetcher, repo, undefined);
  assertEquals(fourth.token, 'tok-2');
  assertEquals(tokenFetches, 2);
});

test('getCopilotToken persists a minted token even when sibling state changed during the exchange', async () => {
  const { repo, setState, getState } = createRepoAndClearCache();
  setState({ knownModels: null, copilotToken: null, quotaSnapshot: null, seat: null });
  let exchanged = false;

  await getCopilotToken(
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
    undefined,
  );

  assertEquals(exchanged, true);
  const persisted = getState() as CopilotUpstreamState;
  assertEquals(persisted.copilotToken?.token, 'tok-concurrent');
  assertEquals(persisted.quotaSnapshot?.fetchedAt, 1);
});

test('resolveCopilotToken maps 429 + Retry-After, transport errors, and caller aborts to OperationErrorResponse values', async () => {
  const { repo } = createRepoAndClearCache();
  let attempts = 0;
  const httpResult = await resolveCopilotToken(
    defaultAuth(),
    async () => {
      attempts++;
      return new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '42', 'content-type': 'text/plain' },
      });
    },
    repo,
    new AbortController().signal,
  );

  expect(attempts).toBe(1);
  expect(httpResult.ok).toBe(false);
  if (httpResult.ok) throw new Error('expected 429 OperationErrorResponse');
  expect(typeof httpResult.error['outbound.http.dialStartedAt']).toBe('number');
  const httpHead = httpResult.error['outbound.http.head'];
  if (!httpHead.ok) throw new Error('expected ok outbound.http.head');
  expect(httpHead.value.status).toBe(429);
  expect(getHeader(httpHead.value.headers, 'retry-after')).toBe('42');
  expect(httpResult.error.response).toEqual({
    ok: false,
    error: { kind: 'raw', body: { kind: 'text', text: 'rate limited' } },
  });

  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const transportErr = new HttpTransportError(new Error('socket reset'));
  const transportPromise = resolveCopilotToken(
    defaultAuth(),
    async () => { throw transportErr; },
    repo,
    new AbortController().signal,
  );
  await vi.runAllTimersAsync();
  const transportResult = await transportPromise;
  vi.useRealTimers();
  vi.restoreAllMocks();

  expect(transportResult.ok).toBe(false);
  if (transportResult.ok) throw new Error('expected transport OperationErrorResponse');
  expect(typeof transportResult.error['outbound.http.dialStartedAt']).toBe('number');
  expect(transportResult.error['outbound.http.head']).toEqual({
    ok: false,
    error: { kind: 'transport', error: transportErr },
  });
  expect(transportResult.error.response).toEqual({
    ok: false,
    error: { kind: 'transport', error: transportErr },
  });

  // Pre-aborted caller returns value-based aborted outcome without throwing or dialing.
  const preAbortController = new AbortController();
  const preAbortReason = new DOMException('caller cancelled', 'AbortError');
  preAbortController.abort(preAbortReason);
  let dialedOnPreAbort = false;
  const preAbortedResult = await resolveCopilotToken(
    defaultAuth(),
    async () => {
      dialedOnPreAbort = true;
      return tokenResponse();
    },
    repo,
    preAbortController.signal,
  );
  expect(dialedOnPreAbort).toBe(false);
  expect(preAbortedResult.ok).toBe(false);
  if (preAbortedResult.ok) throw new Error('expected aborted OperationErrorResponse');
  expect(preAbortedResult.error['outbound.http.dialStartedAt']).toBeUndefined();
  expect(preAbortedResult.error['outbound.http.head']).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: preAbortReason },
  });
  expect(preAbortedResult.error.response).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: preAbortReason },
  });

  // Mid-flight caller abort returns value-based aborted outcome with dialStartedAt and never throws.
  const midAbortController = new AbortController();
  const midAbortReason = new DOMException('aborted mid-dial', 'AbortError');
  const midAbortedResult = await resolveCopilotToken(
    defaultAuth(),
    async () => {
      midAbortController.abort(midAbortReason);
      throw midAbortReason;
    },
    repo,
    midAbortController.signal,
  );
  expect(midAbortedResult.ok).toBe(false);
  if (midAbortedResult.ok) throw new Error('expected mid-dial aborted OperationErrorResponse');
  expect(typeof midAbortedResult.error['outbound.http.dialStartedAt']).toBe('number');
  expect(midAbortedResult.error['outbound.http.head']).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: midAbortReason },
  });
  expect(midAbortedResult.error.response).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: midAbortReason },
  });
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

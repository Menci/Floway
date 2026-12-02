import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  ensureClaudeCodeAccessToken,
  type ClaudeCodeAccessTokenEntry,
} from '../src/access-token.ts';
import { ClaudeCodeOAuthSessionTerminatedError } from '../src/auth/oauth.ts';
import type { ClaudeCodeUpstreamConfig } from '../src/config.ts';
import type { ClaudeCodeQuotaSnapshotEntry, ClaudeCodeUpstreamState } from '../src/state.ts';
import { directFetcher, UpstreamGoneError, type UpstreamRecord, type UpstreamsRepoSlim } from '@floway-dev/upstream';

const accountUuid = 'acc-uuid-1';
const upstreamId = 'up-claude-1';

const baseConfig: ClaudeCodeUpstreamConfig = {
  accounts: [{
    email: 'user@example.com',
    accountUuid,
    organizationUuid: 'org-uuid-1',
    subscriptionType: 'max',
    rateLimitTier: 'default_claude_max_20x',
  }],
};

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'Claude Code',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  config: baseConfig,
  state,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
});

const baseAccount: ClaudeCodeUpstreamState['accounts'][number] = {
  accountUuid,
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-06-01T00:00:00.000Z',
  accessToken: null,
  quotaSnapshot: null,
  usageProbeSnapshot: null,
};

const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;

type SaveStateSpy = ReturnType<typeof vi.fn<(id: string, mutate: (current: unknown) => unknown) => Promise<void>>>;
type GetByIdSpy = ReturnType<typeof vi.fn<(id: string) => Promise<UpstreamRecord | null>>>;

let current: UpstreamRecord | null;
// The states the stub repo actually committed, in order. A mutator that
// returns its argument unchanged serializes back to the stored text, which the
// live repo turns into a no-op, so this records intent-to-write rather than
// call count.
let writes: ClaudeCodeUpstreamState[];
let saveStateSpy: SaveStateSpy;
let getByIdSpy: GetByIdSpy;
let repo: UpstreamsRepoSlim;

beforeEach(() => {
  current = makeRecord({ accounts: [{ ...baseAccount }] });
  writes = [];
  // Mirror the live D1-backed repo: read the stored state, hand it to the
  // mutator, skip the write when the result serializes identically, and fail a
  // write against a row that is gone. Read-after-write matters for the cache
  // tests, which rely on getById observing the just-persisted state.
  saveStateSpy = vi.fn(async (id, mutate) => {
    if (!current) throw new UpstreamGoneError(id);
    const next = mutate(current.state) as ClaudeCodeUpstreamState;
    if (JSON.stringify(next) === JSON.stringify(current.state)) return;
    current = { ...current, state: next };
    writes.push(next);
  });
  getByIdSpy = vi.fn(async () => current);
  repo = {
    getById: async id => {
      const record = await getByIdSpy(id);
      return record === null ? null : { ...record, version: 1 };
    },
    saveState: (id, mutate) => saveStateSpy(id, current => mutate(current, 1)),
  };
});

afterEach(() => vi.restoreAllMocks());

describe('ensureClaudeCodeAccessToken', () => {
  test('refreshes when no token is cached, rotates refresh_token, persists fresh access token', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      access_token: 'at_new', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt_v2', scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const out = await ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher });
    expect(out.freshlyMinted).toBe(true);
    expect(out.entry.token).toBe('at_new');
    expect(out.entry.expiresAt).toBeGreaterThan(Date.now());

    const account = writes[0].accounts[0];
    expect(account.refreshToken).toBe('rt_v2');
    expect(account.accessToken?.token).toBe('at_new');
    expect(account.state).toBe('active');
  });

  test('rotation lands on the state a concurrent quota write left behind', async () => {
    // The row also carries values written on every data-plane response, so a
    // quota snapshot routinely lands between our read and our write. The
    // rotation is derived from whatever the repo hands the mutator, so both
    // changes survive.
    const siblingQuota: ClaudeCodeQuotaSnapshotEntry = {
      fetchedAt: 1781805000000,
      data: {
        status: 'allowed',
        reset: null,
        fallbackAvailable: null,
        fallbackPercentage: null,
        representativeClaim: null,
        overage: null,
        fiveHour: null,
        sevenDay: null,
        raw: { 'anthropic-ratelimit-unified-status': 'allowed' },
      },
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      current = makeRecord({ accounts: [{ ...baseAccount, quotaSnapshot: siblingQuota }] });
      return new Response(JSON.stringify({
        access_token: 'at_new', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt_v2', scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    await ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher });

    expect(writes).toHaveLength(1);
    const account = writes[0].accounts[0];
    expect(account.refreshToken).toBe('rt_v2');
    expect(account.accessToken?.token).toBe('at_new');
    expect(account.quotaSnapshot).toEqual(siblingQuota);
  });

  test('invalid_grant with no sibling rotation (stored RT unchanged) → terminal flip', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      error: 'invalid_grant', error_description: 'Refresh token revoked',
    }), { status: 400, headers: { 'content-type': 'application/json' } }));

    await expect(ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher }))
      .rejects.toBeInstanceOf(ClaudeCodeOAuthSessionTerminatedError);

    expect(writes).toHaveLength(1);
    const persisted = writes[0];
    expect(persisted.accounts[0].state).toBe('refresh_failed');
    expect(persisted.accounts[0].stateMessage).toContain('Refresh token revoked');
    expect(persisted.accounts[0].accessToken).toBeNull();
  });

  test('invalid_grant with a sibling rotation in flight → returns the sibling-minted access token, no terminal flip', async () => {
    // Simulate the race: between our pre-refresh getById and the upstream
    // rejecting our refresh_token, a sibling worker won the rotation and
    // CAS-wrote rt_v2 + at_sibling. Re-read on recovery observes the new
    // pair; we should return it as a non-freshly-minted entry instead of
    // destroying a working credential.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      error: 'invalid_grant', error_description: 'Refresh token revoked',
    }), { status: 400, headers: { 'content-type': 'application/json' } }));
    const siblingEntry: ClaudeCodeAccessTokenEntry = { token: 'at_sibling', expiresAt: farFutureMs, refreshedAt: 'sibling' };
    getByIdSpy.mockImplementationOnce(async () => current).mockImplementationOnce(async () => {
      // Mutate the shared `current` so subsequent reads also see the rotation,
      // matching the live D1 repo's read-after-write semantics.
      current = makeRecord({ accounts: [{ ...baseAccount, refreshToken: 'rt_v2', accessToken: siblingEntry }] });
      return current;
    });

    const out = await ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher });
    expect(out.entry).toEqual(siblingEntry);
    expect(out.freshlyMinted).toBe(false);
    // No terminal-state persist — the recovery path must not touch state.
    expect(saveStateSpy).not.toHaveBeenCalled();
  });

  test('app_session_terminated never attempts race recovery — always flips to terminal', async () => {
    // `app_session_terminated` signals credential death even under a race
    // scenario, so we should not even re-read state; the terminal flip is
    // unconditional. Assert via the absence of a second getById call.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      error: { code: 'app_session_terminated', message: 'Session ended by Anthropic' },
    }), { status: 400, headers: { 'content-type': 'application/json' } }));

    await expect(ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher }))
      .rejects.toBeInstanceOf(ClaudeCodeOAuthSessionTerminatedError);

    expect(getByIdSpy).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    const persisted = writes[0];
    expect(persisted.accounts[0].state).toBe('refresh_failed');
    expect(persisted.accounts[0].stateMessage).toBe('Session ended by Anthropic');
  });
});

describe('ensureClaudeCodeAccessToken (within-isolate herd coalescing)', () => {
  test('10 parallel cold-start ensures share a single /v1/oauth/token mint', async () => {
    // Cold-start fan-out: no cached token, N concurrent callers. Without
    // coalescing each would POST to /v1/oauth/token, the upstream would
    // rotate the refresh token under the first, and the rest would fall
    // into recoverFromRefreshRace — correct but N round-trips per cold
    // start. The in-flight map collapses the herd to one mint.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      access_token: 'at_new', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt_v2', scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher })),
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(saveStateSpy).toHaveBeenCalledTimes(1);
    for (const r of results) {
      expect(r.entry.token).toBe('at_new');
    }
    // Every coalesced waiter reports `freshlyMinted: true` — the contract
    // documented on `EnsuredAccessToken` in access-token.ts is "this
    // call site shared in a real mint," not "drove the mint itself." All
    // ten callers fanned out onto the single in-flight promise here, so
    // all ten observe `freshlyMinted: true`.
    const minted = results.filter(r => r.freshlyMinted).length;
    expect(minted).toBe(10);
  });

  test('reuses an already-rotated token when failedAccessToken is stale instead of double-rotating', async () => {
    current = makeRecord({
      accounts: [{
        ...baseAccount,
        refreshToken: 'rt_v2',
        accessToken: { token: 'at_v2', expiresAt: farFutureMs, refreshedAt: '2026-06-01T01:00:00.000Z' },
      }],
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const out = await ensureClaudeCodeAccessToken({
      upstreamId,
      repo,
      fetcher: directFetcher,
      failedAccessToken: 'at_v1',
    });

    expect(out.entry.token).toBe('at_v2');
    expect(out.freshlyMinted).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('coalesces concurrent 401 retry and control-plane force refresh onto one single flight', async () => {
    current = makeRecord({
      accounts: [{
        ...baseAccount,
        accessToken: { token: 'at_v1', expiresAt: farFutureMs, refreshedAt: '2026-06-01T00:00:00.000Z' },
      }],
    });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await refreshGate;
      return new Response(JSON.stringify({
        access_token: 'at_v2', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt_v2', scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const pRetry1 = ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher, failedAccessToken: 'at_v1' });
    const pRetry2 = ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher, failedAccessToken: 'at_v1' });
    const pForce = ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher, force: true });

    releaseRefresh();
    const [r1, r2, r3] = await Promise.all([pRetry1, pRetry2, pForce]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(saveStateSpy).toHaveBeenCalledTimes(1);
    expect(r1.entry.token).toBe('at_v2');
    expect(r2.entry.token).toBe('at_v2');
    expect(r3.entry.token).toBe('at_v2');
  });

  test('waiter abort does not cancel in-flight OAuth token rotation and persistence', async () => {
    let markStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markStarted = resolve; });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      expect((init as RequestInit | undefined)?.signal).toBeUndefined();
      markStarted();
      await refreshGate;
      return new Response(JSON.stringify({
        access_token: 'at_rotated', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt_rotated', scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const controller = new AbortController();
    const detached: Promise<unknown>[] = [];
    const waiter = ensureClaudeCodeAccessToken({
      upstreamId,
      repo,
      fetcher: directFetcher,
      signal: controller.signal,
      detach: worker => {
        detached.push(Promise.resolve().then(worker));
      },
    });

    await fetchStarted;
    controller.abort(new Error('client disconnected'));
    await expect(waiter).rejects.toThrow('client disconnected');

    releaseRefresh();
    await Promise.all(detached);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.accounts[0]!.refreshToken).toBe('rt_rotated');
    expect(writes[0]!.accounts[0]!.accessToken?.token).toBe('at_rotated');
  });

  test('detached failure after sole waiter aborts propagates to detach worker', async () => {
    let markStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markStarted = resolve; });
    let failRefresh!: (error: Error) => void;
    const refreshPromise = new Promise<Response>((_resolve, reject) => { failRefresh = reject; });
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      markStarted();
      return refreshPromise;
    });

    const controller = new AbortController();
    const detached: Promise<unknown>[] = [];
    const waiter = ensureClaudeCodeAccessToken({
      upstreamId,
      repo,
      fetcher: directFetcher,
      signal: controller.signal,
      detach: worker => {
        detached.push(Promise.resolve().then(worker));
      },
    });

    await fetchStarted;
    controller.abort(new Error('client cancelled'));
    await expect(waiter).rejects.toThrow('client cancelled');

    failRefresh(new Error('oauth backend down'));
    await expect(Promise.all(detached)).rejects.toThrow('oauth backend down');
  });

  test('coalesced waiter does not invoke its own detach when joining an in-flight OAuth refresh', async () => {
    let markStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markStarted = resolve; });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      markStarted();
      await refreshGate;
      return new Response(JSON.stringify({
        access_token: 'at_shared', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt_shared', scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const initiatorDetached: Promise<unknown>[] = [];
    const initiatorDetach = vi.fn((worker: () => Promise<unknown>) => {
      initiatorDetached.push(Promise.resolve().then(worker));
    });
    const waiterDetach = vi.fn((_worker: () => Promise<unknown>) => {});

    const initiator = ensureClaudeCodeAccessToken({
      upstreamId,
      repo,
      fetcher: directFetcher,
      detach: initiatorDetach,
    });
    await fetchStarted;
    const waiter = ensureClaudeCodeAccessToken({
      upstreamId,
      repo,
      fetcher: directFetcher,
      detach: waiterDetach,
    });
    releaseRefresh();

    const [a, b] = await Promise.all([initiator, waiter]);
    await Promise.all(initiatorDetached);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(initiatorDetach).toHaveBeenCalledTimes(1);
    expect(waiterDetach).not.toHaveBeenCalled();
    expect(a.entry.token).toBe('at_shared');
    expect(b.entry.token).toBe('at_shared');
  });

  test('401 retry joining a concurrent in-flight refresh that returns failedAccessToken re-reads DB and rotates to a fresh token', async () => {
    const staleEntry: ClaudeCodeAccessTokenEntry = {
      token: 'at_stale',
      expiresAt: farFutureMs,
      refreshedAt: '2026-06-01T00:00:00.000Z',
    };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: staleEntry }] });

    let releaseRetryRead!: () => void;
    const retryReadGate = new Promise<void>(resolve => { releaseRetryRead = resolve; });
    let markRetryReadPaused!: () => void;
    const retryReadPaused = new Promise<void>(resolve => { markRetryReadPaused = resolve; });

    let firstRead = true;
    const pausedRepo = {
      ...repo,
      getById: vi.fn(async (id: string) => {
        if (firstRead) {
          firstRead = false;
          markRetryReadPaused();
          await retryReadGate;
        }
        return await repo.getById(id);
      }),
    };

    let markFirstOAuthStarted!: () => void;
    const firstOAuthStarted = new Promise<void>(resolve => { markFirstOAuthStarted = resolve; });
    let releaseFirstOAuth!: () => void;
    const firstOAuthGate = new Promise<void>(resolve => { releaseFirstOAuth = resolve; });

    let oauthCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      oauthCalls += 1;
      if (oauthCalls === 1) {
        markFirstOAuthStarted();
        await firstOAuthGate;
        return new Response(JSON.stringify({
          access_token: 'at_stale',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'rt_v2',
          scope: 'user:inference',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        access_token: 'at_fresh',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'rt_v3',
        scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    // Retry caller enters with no in-flight refresh yet and pauses on getById.
    const retryPromise = ensureClaudeCodeAccessToken({
      upstreamId,
      repo: pausedRepo,
      fetcher: directFetcher,
      failedAccessToken: 'at_stale',
    });
    await retryReadPaused;

    // A concurrent forced refresh starts while retry is awaiting getById.
    const forcedPromise = ensureClaudeCodeAccessToken({
      upstreamId,
      repo,
      fetcher: directFetcher,
      force: true,
    });
    await firstOAuthStarted;

    // Release retry's getById so it reaches the second `inFlightRefreshes.get` check.
    releaseRetryRead();
    await Promise.resolve();
    await Promise.resolve();
    releaseFirstOAuth();

    const [forcedOut, retryOut] = await Promise.all([forcedPromise, retryPromise]);
    expect(forcedOut.entry.token).toBe('at_stale');
    expect(retryOut.entry.token).toBe('at_fresh');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect((current!.state as ClaudeCodeUpstreamState).accounts[0]!.refreshToken).toBe('rt_v3');
    expect((current!.state as ClaudeCodeUpstreamState).accounts[0]!.accessToken?.token).toBe('at_fresh');
  });

  test('401 retry invalid_grant race recovery refuses to return failedAccessToken and refreshes with sibling refreshToken', async () => {
    const staleEntry: ClaudeCodeAccessTokenEntry = {
      token: 'at_stale',
      expiresAt: farFutureMs,
      refreshedAt: '2026-06-01T00:00:00.000Z',
    };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: staleEntry }] });

    let getCount = 0;
    const raceRepo = {
      ...repo,
      getById: vi.fn(async (id: string) => {
        getCount += 1;
        if (getCount === 2) {
          current = makeRecord({
            accounts: [{ ...baseAccount, refreshToken: 'rt_sibling', accessToken: staleEntry }],
          });
        }
        return await repo.getById(id);
      }),
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: 'invalid_grant',
        error_description: 'replayed',
      }), { status: 400, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: 'at_fresh_after_race',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'rt_v3',
        scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const out = await ensureClaudeCodeAccessToken({
      upstreamId,
      repo: raceRepo,
      fetcher: directFetcher,
      failedAccessToken: 'at_stale',
    });
    expect(out.entry.token).toBe('at_fresh_after_race');
    expect(out.freshlyMinted).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('ensureClaudeCodeAccessToken (setup-token kind)', () => {
  const setupTokenAccount: ClaudeCodeUpstreamState['accounts'][number] = {
    accountUuid,
    tokenKind: 'setup-token',
    refreshToken: null,
    state: 'active',
    stateUpdatedAt: '2026-06-01T00:00:00.000Z',
    accessToken: { token: 'st_long_lived', expiresAt: farFutureMs, refreshedAt: '2026-06-01T00:00:00.000Z' },
    quotaSnapshot: null,
    usageProbeSnapshot: null,
  };

  test('expired setup-token flips to refresh_failed and surfaces session-terminated (operator must re-import)', async () => {
    const expiredEntry: ClaudeCodeAccessTokenEntry = {
      token: 'st_expired', expiresAt: Date.now() - 60 * 1000, refreshedAt: '2025-01-01T00:00:00Z',
    };
    current = makeRecord({ accounts: [{ ...setupTokenAccount, accessToken: expiredEntry }] });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher }))
      .rejects.toBeInstanceOf(ClaudeCodeOAuthSessionTerminatedError);
    // No upstream call — there's nothing to refresh against.
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(writes).toHaveLength(1);
    const persisted = writes[0];
    expect(persisted.accounts[0].state).toBe('refresh_failed');
    expect(persisted.accounts[0].accessToken).toBeNull();
  });
});

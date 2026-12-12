import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  ensureClaudeCodeAccessToken,
  invalidateClaudeCodeAccessToken,
  type ClaudeCodeAccessTokenEntry,
} from '../src/access-token.ts';
import { ClaudeCodeOAuthSessionTerminatedError } from '../src/auth/oauth.ts';
import type { ClaudeCodeUpstreamConfig } from '../src/config.ts';
import { directFetcher } from '@floway-dev/http';
import { UpstreamGoneError, type OAuthDetach, type UpstreamRecord, type UpstreamStateRepo } from '@floway-dev/upstream';
import type { ClaudeCodeQuotaSnapshotEntry, ClaudeCodeUpstreamState } from '@floway-dev/upstream-claude-code-shared';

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
  optionOverrides: {},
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
let repo: UpstreamStateRepo;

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
  test('10 parallel cold-start ensures share a single /v1/oauth/token mint when detach is supplied', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      access_token: 'at_new', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt_v2', scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const detached: Promise<void>[] = [];
    const detach: OAuthDetach = worker => {
      detached.push(Promise.resolve().then(() => worker()));
    };

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher, detach })),
    );
    await Promise.all(detached);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(saveStateSpy).toHaveBeenCalledTimes(1);
    for (const r of results) {
      expect(r.entry.token).toBe('at_new');
    }
    const minted = results.filter(r => r.freshlyMinted).length;
    expect(minted).toBe(10);
  });

  test('aborting one waiting caller does not abort the shared detached flight', async () => {
    let releaseFetch!: () => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      await new Promise<void>(resolve => {
        releaseFetch = resolve;
      });
      expect((init as RequestInit | undefined)?.signal?.aborted).toBe(false);
      return new Response(JSON.stringify({
        access_token: 'at_isolated', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt_v2', scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const detached: Promise<void>[] = [];
    const detach: OAuthDetach = worker => {
      detached.push(Promise.resolve().then(() => worker()));
    };

    const abortedWaiter = new AbortController();
    const first = ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher, detach });
    const second = ensureClaudeCodeAccessToken({
      upstreamId,
      repo,
      fetcher: directFetcher,
      detach,
      signal: abortedWaiter.signal,
    });
    abortedWaiter.abort(new Error('waiter cancelled'));
    await expect(second).rejects.toThrow('waiter cancelled');

    releaseFetch();
    const out = await first;
    expect(out.entry.token).toBe('at_isolated');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await Promise.all(detached);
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

  test('fresh setup-token is returned cleanly even when force: true', async () => {
    current = makeRecord({ accounts: [{ ...setupTokenAccount }] });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const out = await ensureClaudeCodeAccessToken({ upstreamId, repo, fetcher: directFetcher, force: true });
    expect(out.entry.token).toBe('st_long_lived');
    expect(out.freshlyMinted).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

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

describe('invalidateClaudeCodeAccessToken (compare-and-clear)', () => {
  test('clears a matching OAuth token and preserves a newer token or setup-token', async () => {
    const oldToken: ClaudeCodeAccessTokenEntry = {
      token: 'at_old',
      expiresAt: farFutureMs,
      refreshedAt: '2026-06-01T00:00:00.000Z',
    };
    const newerToken: ClaudeCodeAccessTokenEntry = {
      token: 'at_newer',
      expiresAt: farFutureMs,
      refreshedAt: '2026-06-01T00:01:00.000Z',
    };

    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: newerToken }] });
    await invalidateClaudeCodeAccessToken({ upstreamId, repo, rejectedToken: 'at_old' });
    expect(writes).toHaveLength(0);
    expect((current.state as ClaudeCodeUpstreamState).accounts[0].accessToken).toEqual(newerToken);

    await invalidateClaudeCodeAccessToken({ upstreamId, repo, rejectedToken: 'at_newer' });
    expect(writes).toHaveLength(1);
    expect((current.state as ClaudeCodeUpstreamState).accounts[0].accessToken).toBeNull();
    expect((current.state as ClaudeCodeUpstreamState).accounts[0].refreshToken).toBe('rt_v1');

    // A concurrent re-import to setup-token is never cleared even if token string matched.
    current = makeRecord({
      accounts: [{
        ...baseAccount,
        tokenKind: 'setup-token',
        refreshToken: null,
        accessToken: oldToken,
      }],
    });
    await invalidateClaudeCodeAccessToken({ upstreamId, repo, rejectedToken: 'at_old' });
    expect(writes).toHaveLength(1);
    expect((current.state as ClaudeCodeUpstreamState).accounts[0].accessToken).toEqual(oldToken);
  });
});

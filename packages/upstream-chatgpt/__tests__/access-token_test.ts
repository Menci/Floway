import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from './upstream-state-repo.ts';
import {
  ChatGPTAccessOnlyCredentialError,
  ensureChatGPTAccessToken,
  invalidateChatGPTAccessToken,
  type ChatGPTAccessTokenEntry,
} from '../src/access-token.ts';
import { ChatGPTOAuthRequestError, ChatGPTOAuthSessionTerminatedError } from '../src/auth/oauth.ts';
import type { ChatGPTUpstreamState } from '../src/state.ts';
import { directFetcher, type Fetcher, type UpstreamRecord } from '@floway-dev/upstream';

const accountId = 'acc_1';
const upstreamId = 'up_a';

const makeRecord = (state: ChatGPTUpstreamState): UpstreamRecord => ({
  id: upstreamId,
  kind: 'chatgpt',
  name: 'ChatGPT',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  config: { accounts: [{ email: 'a@b.com', chatgptAccountId: accountId, chatgptUserId: 'usr', planType: 'plus' }] },
  state,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
});

const baseAccount = {
  chatgptAccountId: accountId,
  refresh_token: 'rt_v1',
  state: 'active' as const,
  state_updated_at: '2026-06-01T00:00:00.000Z',
  openaiDeviceId: '11111111-2222-4333-8444-555555555555',
  accessToken: null as ChatGPTAccessTokenEntry | null,
  quotaSnapshot: null,
};

const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;

const idToken = (planType = 'plus'): string => [
  Buffer.from('{}').toString('base64url'),
  Buffer.from(JSON.stringify({
    email: 'a@b.com',
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      chatgpt_user_id: 'usr',
      chatgpt_plan_type: planType,
    },
  })).toString('base64url'),
  Buffer.from('signature').toString('base64url'),
].join('.');

const oauthOkResponse = (overrides: Partial<{ access_token: string; refresh_token: string; expires_in: number; id_token?: string }> = {}): Response => new Response(JSON.stringify({
  access_token: overrides.access_token ?? 'at_minted',
  refresh_token: overrides.refresh_token ?? 'rt_v2',
  ...(overrides.id_token === undefined ? { id_token: idToken() } : { id_token: overrides.id_token }),
  expires_in: overrides.expires_in ?? 3600,
}), { status: 200, headers: { 'content-type': 'application/json' } });

let current: UpstreamRecord | null;
let repo: UpstreamStateRepoStub;

beforeEach(() => {
  current = makeRecord({ accounts: [{ ...baseAccount }] });
  repo = createUpstreamStateRepoStub(() => current, state => {
    current = { ...current!, state: state as ChatGPTUpstreamState };
  });
});

afterEach(() => vi.restoreAllMocks());

const storedState = (): ChatGPTUpstreamState => current!.state as ChatGPTUpstreamState;

describe('ensureChatGPTAccessToken persistence monotonicity and error propagation', () => {
  test('an older refresh cannot replace a newer persisted token or newer plan observation', async () => {
    const newer: ChatGPTAccessTokenEntry = {
      token: 'at_newer',
      expiresAt: farFutureMs,
      refreshedAt: '2099-08-10T00:00:02.000Z',
      planType: 'free',
    };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: newer }] });
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(
      oauthOkResponse({ access_token: 'at_older', refresh_token: 'rt_v2', id_token: idToken('team') }),
    );

    const effective = await ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher, force: true });
    const expected = { ...newer, planObservedAt: newer.refreshedAt };
    expect(effective).toEqual(expected);
    expect(storedState().accounts[0].accessToken).toEqual(expected);
  });

  test('orders token and explicit plan observations independently during forced refresh', async () => {
    const tokenOnly: ChatGPTAccessTokenEntry = {
      token: 'at_t3',
      expiresAt: farFutureMs,
      refreshedAt: '2099-08-10T00:00:03.000Z',
    };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: tokenOnly }] });
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(
      oauthOkResponse({ access_token: 'at_minted_earlier', refresh_token: 'rt_v2', id_token: idToken('free') }),
    );

    const effective = await ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo,
      fetcher,
      force: true,
      fallbackPlan: { planType: 'plus', observedAt: '2099-08-10T00:00:02.000Z' },
    });
    expect(effective).toEqual({
      ...tokenOnly,
      planType: 'plus',
      planObservedAt: '2099-08-10T00:00:02.000Z',
    });
    expect(storedState().accounts[0].accessToken).toEqual(effective);
  });

  test('propagates storage failures so the request path surfaces them', async () => {
    repo.saveState.mockRejectedValueOnce(new Error('D1 boom'));
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(oauthOkResponse());
    await expect(
      ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher, force: true }),
    ).rejects.toThrow('D1 boom');
  });
});

describe('invalidateChatGPTAccessToken', () => {
  test('retains a newer usable token and clears an already-expired retained token instead of returning it', async () => {
    const usableWinner: ChatGPTAccessTokenEntry = { token: 'at_winner', expiresAt: farFutureMs, refreshedAt: '2026-08-10T00:00:02.000Z' };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: usableWinner }] });
    expect(await invalidateChatGPTAccessToken(repo, upstreamId, accountId, 'at_failed')).toEqual(usableWinner);
    expect(storedState().accounts[0].accessToken).toEqual(usableWinner);

    const expiredWinner: ChatGPTAccessTokenEntry = { token: 'at_expired_winner', expiresAt: Date.now() - 1000, refreshedAt: '2026-08-10T00:00:02.000Z' };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: expiredWinner }] });
    expect(await invalidateChatGPTAccessToken(repo, upstreamId, accountId, 'at_failed')).toBeNull();
    expect(storedState().accounts[0].accessToken).toBeNull();
  });
});

describe('ensureChatGPTAccessToken', () => {
  test('spends an access-only token to its actual expiry, ignoring the renewable skew', async () => {
    const entry: ChatGPTAccessTokenEntry = { token: 'at_only', expiresAt: Date.now() + 60_000, refreshedAt: 'now' };
    current = makeRecord({ accounts: [{ ...baseAccount, refresh_token: null, accessToken: entry }] });
    const fetcher = vi.fn<Fetcher>();
    expect(await ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher })).toEqual(entry);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test('treats an unknown expiry on a renewable credential as unusable', async () => {
    const entry: ChatGPTAccessTokenEntry = { token: 'at_unknown', expiresAt: null, refreshedAt: 'now' };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: entry }] });
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(oauthOkResponse({ access_token: 'at_minted', refresh_token: 'rt_v2' }));
    const out = await ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher });
    expect(out.token).toBe('at_minted');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(storedState().accounts[0].refresh_token).toBe('rt_v2');
  });

  test('refuses a forced refresh of an access-only credential', async () => {
    const entry: ChatGPTAccessTokenEntry = { token: 'at_only', expiresAt: null, refreshedAt: 'now' };
    current = makeRecord({ accounts: [{ ...baseAccount, refresh_token: null, accessToken: entry }] });
    const fetcher = vi.fn<Fetcher>();
    await expect(ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher, force: true }))
      .rejects.toBeInstanceOf(ChatGPTAccessOnlyCredentialError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test('keeps a null account id isolated from the string "null"', async () => {
    current = makeRecord({ accounts: [{ ...baseAccount, chatgptAccountId: null }] });
    let releaseFetch!: () => void;
    const fetchStarted = new Promise<void>(resolve => {
      releaseFetch = resolve;
    });
    let resolveResponse!: (res: Response) => void;
    const responsePromise = new Promise<Response>(resolve => {
      resolveResponse = resolve;
    });
    const fetcher = vi.fn<Fetcher>(async () => {
      releaseFetch();
      return await responsePromise;
    });

    const nullAccountEnsure = ensureChatGPTAccessToken({ upstreamId, accountId: null, repo, fetcher });
    await fetchStarted;
    await expect(ensureChatGPTAccessToken({ upstreamId, accountId: 'null', repo, fetcher })).rejects.toThrow();
    resolveResponse(oauthOkResponse({ access_token: 'at_null_acc' }));
    await expect(nullAccountEnsure).resolves.toMatchObject({ token: 'at_null_acc' });
  });

  test('coalesces concurrent forced, 401-retry, and cold requests onto one single-flight rotation and detaches only on initiator', async () => {
    current = makeRecord({
      accounts: [{
        ...baseAccount,
        accessToken: { token: 'at_stale', expiresAt: farFutureMs, refreshedAt: '2026-06-01T00:00:00.000Z' },
      }],
    });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    let finishOAuth!: (res: Response) => void;
    const oauthPending = new Promise<Response>(resolve => {
      finishOAuth = resolve;
    });
    const fetcher = vi.fn<Fetcher>(async () => {
      markStarted();
      return await oauthPending;
    });

    const initiatorDetached: Promise<unknown>[] = [];
    const initiatorDetach = vi.fn((worker: () => Promise<unknown>) => {
      initiatorDetached.push(Promise.resolve().then(worker));
    });
    const waiterDetach = vi.fn((_worker: () => Promise<unknown>) => {});

    const forcedCall = ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo,
      fetcher,
      force: true,
      detach: initiatorDetach,
    });
    await started;
    const retry401Call = ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo,
      fetcher,
      failedAccessToken: 'at_stale',
      detach: waiterDetach,
    });
    const another401Call = ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo,
      fetcher,
      failedAccessToken: 'at_stale',
      detach: waiterDetach,
    });
    const controlPlaneCall = ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher });

    finishOAuth(oauthOkResponse({ access_token: 'at_single', refresh_token: 'rt_v2' }));
    const results = await Promise.all([forcedCall, retry401Call, another401Call, controlPlaneCall]);
    await Promise.all(initiatorDetached);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(initiatorDetach).toHaveBeenCalledTimes(1);
    expect(waiterDetach).not.toHaveBeenCalled();
    for (const entry of results) {
      expect(entry.token).toBe('at_single');
    }
    expect(storedState().accounts[0].refresh_token).toBe('rt_v2');
    expect(storedState().accounts[0].accessToken?.token).toBe('at_single');
  });

  test('reuses an already-rotated usable token when failedAccessToken is stale, without re-rotating', async () => {
    const newer: ChatGPTAccessTokenEntry = { token: 'at_newer', expiresAt: farFutureMs, refreshedAt: '2026-08-10T00:00:02.000Z' };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: newer }] });
    const fetcher = vi.fn<Fetcher>();
    const out = await ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher, failedAccessToken: 'at_old' });
    expect(out).toEqual(newer);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test('never reuses an expired retained token on 401 retry', async () => {
    const expired: ChatGPTAccessTokenEntry = { token: 'at_expired_other', expiresAt: Date.now() - 10_000, refreshedAt: '2026-08-10T00:00:02.000Z' };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: expired }] });
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(oauthOkResponse({ access_token: 'at_fresh', refresh_token: 'rt_v2' }));
    const out = await ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher, failedAccessToken: 'at_old' });
    expect(out.token).toBe('at_fresh');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test('aborting a waiting caller does not cancel the in-flight OAuth rotation and persistence', async () => {
    let markStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    let resolveOAuth!: (res: Response) => void;
    const oauthPending = new Promise<Response>(resolve => {
      resolveOAuth = resolve;
    });
    const fetcher = vi.fn<Fetcher>(async (_url, init) => {
      expect(init?.signal).toBeUndefined();
      markStarted();
      return await oauthPending;
    });

    const detachedPromises: Promise<unknown>[] = [];
    const detach = (worker: () => Promise<unknown>) => {
      detachedPromises.push(Promise.resolve().then(worker));
    };

    const controller = new AbortController();
    const abortedWait = ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo,
      fetcher,
      signal: controller.signal,
      detach,
    });
    await fetchStarted;
    controller.abort(new Error('client cancelled'));
    await expect(abortedWait).rejects.toThrow('client cancelled');

    resolveOAuth(oauthOkResponse({ access_token: 'at_persisted', refresh_token: 'rt_persisted' }));
    await Promise.all(detachedPromises);

    expect(storedState().accounts[0].refresh_token).toBe('rt_persisted');
    expect(storedState().accounts[0].accessToken?.token).toBe('at_persisted');

    const nextCaller = await ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher });
    expect(nextCaller.token).toBe('at_persisted');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test('detached failure after sole waiter aborts routes the error to detach without unhandled rejections', async () => {
    let markStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    let rejectOAuth!: (err: unknown) => void;
    const oauthPending = new Promise<Response>((_resolve, reject) => {
      rejectOAuth = reject;
    });
    const fetcher = vi.fn<Fetcher>(async () => {
      markStarted();
      return await oauthPending;
    });

    const detachedPromises: Promise<unknown>[] = [];
    const detach = (worker: () => Promise<unknown>) => {
      detachedPromises.push(Promise.resolve().then(worker));
    };

    const controller = new AbortController();
    const wait = ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo,
      fetcher,
      signal: controller.signal,
      detach,
    });
    await fetchStarted;
    controller.abort(new Error('waiter left'));
    await expect(wait).rejects.toThrow('waiter left');

    rejectOAuth(new Error('oauth socket reset'));
    await expect(Promise.all(detachedPromises)).rejects.toThrow('oauth socket reset');
  });

  test('invalid_grant with a sibling rotation in flight returns the sibling-minted access token without persisting', async () => {
    const siblingEntry: ChatGPTAccessTokenEntry = { token: 'at_sibling', expiresAt: farFutureMs, refreshedAt: 'sibling' };
    repo.getById
      .mockImplementationOnce(async () => current === null ? null : { ...current, version: 1 })
      .mockImplementationOnce(async () => {
        current = makeRecord({ accounts: [{ ...baseAccount, refresh_token: 'rt_v2', accessToken: siblingEntry }] });
        return { ...current, version: 1 };
      });
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(new Response(JSON.stringify({
      error: { code: 'invalid_grant', message: 'replayed' },
    }), { status: 400, headers: { 'content-type': 'application/json' } }));

    const out = await ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher });
    expect(out).toEqual(siblingEntry);
    expect(repo.writes).toEqual([]);
  });

  test('invalid_grant with stored RT unchanged persists refresh_failed and rethrows ChatGPTOAuthSessionTerminatedError', async () => {
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(new Response(JSON.stringify({
      error: { code: 'invalid_grant', message: 'revoked' },
    }), { status: 400, headers: { 'content-type': 'application/json' } }));

    await expect(ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher }))
      .rejects.toBeInstanceOf(ChatGPTOAuthSessionTerminatedError);
    expect(storedState().accounts[0].state).toBe('refresh_failed');
    expect(storedState().accounts[0].state_message).toBe('revoked');
  });

  test('persists a rotated refresh token before surfacing malformed id_token plan metadata as ChatGPTOAuthRequestError', async () => {
    const malformedIdToken = [
      Buffer.from('{}').toString('base64url'),
      Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: 42 } })).toString('base64url'),
      Buffer.from('signature').toString('base64url'),
    ].join('.');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      access_token: 'at', refresh_token: 'rt_v2', id_token: malformedIdToken, expires_in: 600,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await expect(ensureChatGPTAccessToken({ upstreamId, accountId, repo, fetcher: directFetcher }))
      .rejects.toBeInstanceOf(ChatGPTOAuthRequestError);
    expect(storedState().accounts[0].refresh_token).toBe('rt_v2');
  });

  test('401 retry joining a concurrent in-flight refresh that returns failedAccessToken re-reads DB and rotates to a fresh token', async () => {
    const staleEntry: ChatGPTAccessTokenEntry = {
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
    const fetcher = vi.fn<Fetcher>(async () => {
      oauthCalls += 1;
      if (oauthCalls === 1) {
        markFirstOAuthStarted();
        await firstOAuthGate;
        return oauthOkResponse({ access_token: 'at_stale', refresh_token: 'rt_v2' });
      }
      return oauthOkResponse({ access_token: 'at_fresh', refresh_token: 'rt_v3' });
    });

    // Retry caller enters with no in-flight refresh yet and pauses on getById.
    const retryPromise = ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo: pausedRepo,
      fetcher,
      failedAccessToken: 'at_stale',
    });
    await retryReadPaused;

    // A concurrent forced refresh starts while retry is awaiting getById.
    const forcedPromise = ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo,
      fetcher,
      force: true,
    });
    await firstOAuthStarted;

    // Release retry's getById so it reaches the second `inFlightRefreshes.get` check.
    releaseRetryRead();
    await Promise.resolve();
    await Promise.resolve();
    releaseFirstOAuth();

    const [forcedOut, retryOut] = await Promise.all([forcedPromise, retryPromise]);
    expect(forcedOut.token).toBe('at_stale');
    expect(retryOut.token).toBe('at_fresh');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(storedState().accounts[0].refresh_token).toBe('rt_v3');
    expect(storedState().accounts[0].accessToken?.token).toBe('at_fresh');
  });

  test('failedAccessToken + invalid_grant race recovery re-refreshes with sibling rotated RT when sibling accessToken equals failedAccessToken, and reuses sibling token when distinct', async () => {
    const rejectedEntry: ChatGPTAccessTokenEntry = {
      token: 'at_rejected',
      expiresAt: farFutureMs,
      refreshedAt: '2026-06-01T00:00:00.000Z',
    };
    current = makeRecord({ accounts: [{ ...baseAccount, refresh_token: 'rt_v1', accessToken: rejectedEntry }] });

    const seenRefreshTokens: string[] = [];
    const fetcher = vi.fn<Fetcher>(async (_url, init) => {
      const params = new URLSearchParams(String(init?.body ?? ''));
      const rt = params.get('refresh_token') ?? '';
      seenRefreshTokens.push(rt);
      if (rt === 'rt_v1') {
        current = makeRecord({
          accounts: [{ ...baseAccount, refresh_token: 'rt_v2', accessToken: rejectedEntry }],
        });
        return new Response(JSON.stringify({
          error: { code: 'invalid_grant', message: 'refresh token already rotated' },
        }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return oauthOkResponse({ access_token: 'at_recovered_fresh', refresh_token: 'rt_v3' });
    });

    const recovered = await ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo,
      fetcher,
      failedAccessToken: 'at_rejected',
    });
    expect(seenRefreshTokens).toEqual(['rt_v1', 'rt_v2']);
    expect(recovered.token).toBe('at_recovered_fresh');
    expect(storedState().accounts[0].refresh_token).toBe('rt_v3');
    expect(storedState().accounts[0].state).toBe('active');

    const siblingFresh: ChatGPTAccessTokenEntry = {
      token: 'at_sibling_fresh',
      expiresAt: farFutureMs,
      refreshedAt: '2026-06-01T00:01:00.000Z',
    };
    current = makeRecord({ accounts: [{ ...baseAccount, refresh_token: 'rt_v3', accessToken: rejectedEntry }] });
    let secondOAuthCalls = 0;
    const reuseFetcher = vi.fn<Fetcher>(async () => {
      secondOAuthCalls += 1;
      current = makeRecord({
        accounts: [{ ...baseAccount, refresh_token: 'rt_v4', accessToken: siblingFresh }],
      });
      return new Response(JSON.stringify({
        error: { code: 'invalid_grant', message: 'refresh token already rotated' },
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    });

    const reused = await ensureChatGPTAccessToken({
      upstreamId,
      accountId,
      repo,
      fetcher: reuseFetcher,
      failedAccessToken: 'at_rejected',
    });
    expect(secondOAuthCalls).toBe(1);
    expect(reused).toEqual(siblingFresh);
    expect(storedState().accounts[0].state).toBe('active');
  });
});

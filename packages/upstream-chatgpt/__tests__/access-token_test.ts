import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from './upstream-state-repo.ts';
import {
  acquireChatGPTAccessTokenLease,
  ensureChatGPTAccessToken,
  isChatGPTAccessTokenUsable,
  mintChatGPTAccessToken,
  type ChatGPTAccessTokenEntry,
} from '../src/access-token.ts';
import { ChatGPTOAuthSessionTerminatedError } from '../src/auth/oauth.ts';
import type { ChatGPTUpstreamState } from '../src/state.ts';
import { directFetcher } from '@floway-dev/http';
import type { OAuthDetach, UpstreamRecord } from '@floway-dev/upstream';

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
  optionOverrides: {},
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

let current: UpstreamRecord | null;
let repo: UpstreamStateRepoStub;

beforeEach(() => {
  current = makeRecord({ accounts: [{ ...baseAccount }] });
  // Write-through, so a subsequent read observes what the last write landed.
  repo = createUpstreamStateRepoStub(() => current, state => {
    current = { ...current!, state: state as ChatGPTUpstreamState };
  });
});

afterEach(() => vi.restoreAllMocks());

const storedState = (): ChatGPTUpstreamState => current!.state as ChatGPTUpstreamState;

describe('access token persistence merge semantics (via ensureChatGPTAccessToken)', () => {
  test('an older explicit plan observation cannot replace a newer one', async () => {
    const newer: ChatGPTAccessTokenEntry = {
      token: 'at_newer',
      expiresAt: farFutureMs,
      refreshedAt: '2026-08-10T00:00:02.000Z',
      planType: 'free',
    };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: newer }] });
    const older: ChatGPTAccessTokenEntry = {
      token: 'at_older',
      expiresAt: farFutureMs,
      refreshedAt: '2026-08-10T00:00:01.000Z',
      planType: 'team',
    };
    const effective = await ensureChatGPTAccessToken(repo, upstreamId, accountId, async () => older, true);
    const expected = { ...newer, planObservedAt: newer.refreshedAt };
    expect(effective).toEqual(expected);
    expect(storedState().accounts[0].accessToken).toEqual(expected);
  });

  test('orders token and explicit plan observations independently', async () => {
    const tokenOnly: ChatGPTAccessTokenEntry = {
      token: 'at_t3',
      expiresAt: farFutureMs,
      refreshedAt: '2026-08-10T00:00:03.000Z',
    };
    await ensureChatGPTAccessToken(repo, upstreamId, accountId, async () => tokenOnly, true);
    await ensureChatGPTAccessToken(repo, upstreamId, accountId, async () => ({
      token: 'at_t1',
      expiresAt: farFutureMs,
      refreshedAt: '2026-08-10T00:00:01.000Z',
      planType: 'free',
      planObservedAt: '2026-08-10T00:00:01.000Z',
    }), true);
    const effective = await ensureChatGPTAccessToken(repo, upstreamId, accountId, async () => ({
      token: 'at_t2',
      expiresAt: farFutureMs,
      refreshedAt: '2026-08-10T00:00:02.000Z',
      planType: 'plus',
      planObservedAt: '2026-08-10T00:00:02.000Z',
    }), true);
    expect(effective).toEqual({
      ...tokenOnly,
      planType: 'plus',
      planObservedAt: '2026-08-10T00:00:02.000Z',
    });
    expect(storedState().accounts[0].accessToken).toEqual(effective);
  });

  test('propagates storage failures so the request path surfaces them', async () => {
    repo.saveState.mockRejectedValueOnce(new Error('D1 boom'));
    const entry: ChatGPTAccessTokenEntry = { token: 'at_new', expiresAt: farFutureMs, refreshedAt: 'now' };
    await expect(ensureChatGPTAccessToken(repo, upstreamId, accountId, async () => entry, true)).rejects.toThrow('D1 boom');
  });
});

describe('ensureChatGPTAccessToken', () => {
  test('spends an access-only token to its actual expiry, ignoring the renewable skew', async () => {
    const entry: ChatGPTAccessTokenEntry = { token: 'at_only', expiresAt: Date.now() + 60_000, refreshedAt: 'now' };
    current = makeRecord({ accounts: [{ ...baseAccount, refresh_token: null, accessToken: entry }] });
    const mint = vi.fn();
    expect(await ensureChatGPTAccessToken(repo, upstreamId, accountId, mint)).toEqual(entry);
    expect(mint).not.toHaveBeenCalled();
  });

  test('treats an unknown expiry on a renewable credential as unusable', async () => {
    const entry: ChatGPTAccessTokenEntry = { token: 'at_unknown', expiresAt: null, refreshedAt: 'now' };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: entry }] });
    const minted: ChatGPTAccessTokenEntry = { token: 'at_minted', expiresAt: farFutureMs, refreshedAt: 'now' };
    const mint = vi.fn().mockResolvedValue(minted);
    expect(await ensureChatGPTAccessToken(repo, upstreamId, accountId, mint)).toEqual(minted);
    expect(mint).toHaveBeenCalledWith('rt_v1', expect.any(AbortSignal));
  });

  test('refuses a forced refresh of an access-only credential', async () => {
    const entry: ChatGPTAccessTokenEntry = { token: 'at_only', expiresAt: null, refreshedAt: 'now' };
    current = makeRecord({ accounts: [{ ...baseAccount, refresh_token: null, accessToken: entry }] });
    const mint = vi.fn();
    await expect(ensureChatGPTAccessToken(repo, upstreamId, accountId, mint, true)).rejects.toThrow();
    expect(mint).not.toHaveBeenCalled();
  });

  test('keeps a null account id in a different in-flight slot from the string "null"', async () => {
    current = makeRecord({ accounts: [{ ...baseAccount, chatgptAccountId: null }] });
    const minted: ChatGPTAccessTokenEntry = { token: 'at_minted', expiresAt: farFutureMs, refreshedAt: 'now' };
    const detached: Promise<void>[] = [];
    const detach: OAuthDetach = worker => {
      detached.push(Promise.resolve().then(() => worker()));
    };
    let resolveMint!: (entry: ChatGPTAccessTokenEntry) => void;
    const mint = vi.fn(() => new Promise<ChatGPTAccessTokenEntry>(resolve => {
      resolveMint = resolve;
    }));
    const nullAccountEnsure = ensureChatGPTAccessToken(repo, upstreamId, null, mint, false, { detach });
    await expect(ensureChatGPTAccessToken(repo, upstreamId, 'null', vi.fn(), false, { detach })).rejects.toThrow();
    resolveMint(minted);
    await expect(nullAccountEnsure).resolves.toEqual(minted);
    await Promise.all(detached);
  });

  test('coalesces concurrent refreshes via detach and isolates waiter aborts from the shared flight', async () => {
    const minted: ChatGPTAccessTokenEntry = { token: 'at_shared', expiresAt: farFutureMs, refreshedAt: 'now' };
    const detached: Promise<void>[] = [];
    const detach: OAuthDetach = worker => {
      detached.push(Promise.resolve().then(() => worker()));
    };
    let releaseMint!: () => void;
    const mint = vi.fn(async (_rt: string, flightSignal: AbortSignal) => {
      await new Promise<void>(resolve => {
        releaseMint = resolve;
      });
      expect(flightSignal.aborted).toBe(false);
      return minted;
    });

    const abortedWaiter = new AbortController();
    const first = ensureChatGPTAccessToken(repo, upstreamId, accountId, mint, false, { detach });
    const second = ensureChatGPTAccessToken(repo, upstreamId, accountId, mint, false, {
      detach,
      signal: abortedWaiter.signal,
    });
    abortedWaiter.abort(new Error('caller cancelled'));
    await expect(second).rejects.toThrow('caller cancelled');

    releaseMint();
    await expect(first).resolves.toEqual(minted);
    expect(mint).toHaveBeenCalledTimes(1);
    await Promise.all(detached);
  });

  test('invalid_grant with a sibling rotation in flight → returns the sibling-minted access token, no persist', async () => {
    const siblingEntry: ChatGPTAccessTokenEntry = { token: 'at_sibling', expiresAt: farFutureMs, refreshedAt: 'sibling' };
    repo.getById.mockImplementationOnce(async () => current === null ? null : { ...current, version: 1 }).mockImplementationOnce(async () => {
      current = makeRecord({ accounts: [{ ...baseAccount, refresh_token: 'rt_v2', accessToken: siblingEntry }] });
      return { ...current, version: 1 };
    });
    const mint = vi.fn().mockRejectedValue(new ChatGPTOAuthSessionTerminatedError({ code: 'invalid_grant', message: 'replayed' }));

    const out = await ensureChatGPTAccessToken(repo, upstreamId, accountId, mint);
    expect(out).toEqual(siblingEntry);
    expect(repo.writes).toEqual([]);
  });

  test('invalid_grant with stored RT unchanged → rethrows for the caller to flip to terminal', async () => {
    const mint = vi.fn().mockRejectedValue(new ChatGPTOAuthSessionTerminatedError({ code: 'invalid_grant', message: 'revoked' }));
    await expect(ensureChatGPTAccessToken(repo, upstreamId, accountId, mint)).rejects.toBeInstanceOf(ChatGPTOAuthSessionTerminatedError);
    expect(repo.writes).toEqual([]);
  });
});

describe('acquireChatGPTAccessTokenLease', () => {
  test('invalidateAndCheckSibling rejects unusable sibling tokens (Q15)', async () => {
    const initial: ChatGPTAccessTokenEntry = { token: 'at_initial', expiresAt: farFutureMs, refreshedAt: 'now' };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: initial }] });

    const lease = await acquireChatGPTAccessTokenLease(repo, upstreamId, accountId, vi.fn());
    expect(isChatGPTAccessTokenUsable(lease.entry, true)).toBe(true);

    // Sibling writes a different token that is within the 5-minute renewable skew window.
    const nearExpirySibling: ChatGPTAccessTokenEntry = {
      token: 'at_sibling_expiring',
      expiresAt: Date.now() + 60_000,
      refreshedAt: new Date().toISOString(),
    };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: nearExpirySibling }] });
    expect(await lease.invalidateAndCheckSibling()).toBeNull();

    // Sibling writes a genuinely usable token -> returned directly.
    const freshSibling: ChatGPTAccessTokenEntry = {
      token: 'at_sibling_fresh',
      expiresAt: farFutureMs,
      refreshedAt: new Date().toISOString(),
    };
    current = makeRecord({ accounts: [{ ...baseAccount, accessToken: freshSibling }] });
    expect(await lease.invalidateAndCheckSibling()).toEqual(freshSibling);
  });
});

describe('mintChatGPTAccessToken', () => {
  test('persists a rotated refresh token before surfacing malformed plan metadata', async () => {
    const idToken = [
      Buffer.from('{}').toString('base64url'),
      Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: 42 } })).toString('base64url'),
      Buffer.from('signature').toString('base64url'),
    ].join('.');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      access_token: 'at', refresh_token: 'rt_v2', id_token: idToken, expires_in: 600,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const persistRotation = vi.fn(async () => {});
    await expect(mintChatGPTAccessToken('rt_v1', directFetcher, persistRotation)).rejects.toThrow();
    expect(persistRotation).toHaveBeenCalledWith('rt_v2');
  });
});

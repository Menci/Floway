import {
  ClaudeCodeOAuthSessionTerminatedError,
  refreshClaudeCodeAccessToken,
  type ClaudeCodeOAuthTokenResponse,
} from './auth/oauth.ts';
import { logInfo, logWarn } from './log.ts';
import type { Fetcher } from '@floway-dev/http';
import { secret, type Secret } from '@floway-dev/pipeline';
import {
  resolveOAuthAccessToken,
  type OAuthAccountState,
  type OAuthDetach,
  type UpstreamStateRepo,
} from '@floway-dev/upstream';
import {
  readClaudeCodeUpstreamState,
  replaceSoleAccount,
  type ClaudeCodeAccessTokenEntry,
  type ClaudeCodeAccountCredential,
} from '@floway-dev/upstream-claude-code-shared';

export type { ClaudeCodeAccessTokenEntry };

// Data-plane token lease tying the resolved bearer, credential class, mint
// freshness, sealed `Authorization` header, and OAuth-only invalidation hook
// together so 401 retry never wipes or 503s a `setup-token`.
export interface ClaudeCodeAccessTokenLease {
  readonly entry: ClaudeCodeAccessTokenEntry;
  readonly tokenKind: ClaudeCodeAccountCredential['tokenKind'];
  readonly freshlyMinted: boolean;
  readonly authorizationHeader: Secret<string>;
  readonly invalidate: () => Promise<void>;
}

// Refresh window: a cached token within this much of expiry counts as
// already-expired so the next call mints a fresh one rather than racing the
// upstream clock. Matches Codex's pre-call freshness gate.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

const isAccessTokenFresh = (entry: ClaudeCodeAccessTokenEntry): boolean =>
  entry.expiresAt > Date.now() + REFRESH_SKEW_MS;

export interface EnsureClaudeCodeAccessTokenArgs {
  upstreamId: string;
  repo: UpstreamStateRepo;
  fetcher: Fetcher;
  // When true, skip the "cached access_token is still fresh" fast-path and
  // always call the OAuth refresh endpoint. Dashboard's Refresh button sets
  // this so the operator sees the row's tokens actually rotate; the data plane
  // leaves it false so a live request served from cache stays cheap.
  force?: boolean;
  signal?: AbortSignal;
  detach?: OAuthDetach;
  timeoutMs?: number;
  // Optional pre-loaded account snapshot from the caller's single fresh DB
  // read. Consumed once on the initial resolution attempt so the hot path
  // issues only one `getById`; race recovery and recursive retries still read
  // fresh state from storage.
  initialAccount?: ClaudeCodeAccountCredential;
}

interface ResolvedClaudeCodeEntry {
  readonly entry: ClaudeCodeAccessTokenEntry;
  readonly tokenKind: ClaudeCodeAccountCredential['tokenKind'];
}

interface MintedClaudeCodeTokens extends ClaudeCodeOAuthTokenResponse {
  readonly refresh_token: string;
}

const toOAuthAccountState = (
  account: ClaudeCodeAccountCredential,
): OAuthAccountState<ResolvedClaudeCodeEntry, ClaudeCodeAccountCredential> => ({
  account,
  active: account.state === 'active',
  refreshToken: account.tokenKind === 'oauth' ? account.refreshToken : null,
  accessToken: account.accessToken === null
    ? null
    : { entry: account.accessToken, tokenKind: account.tokenKind },
  accessTokenUsable: account.accessToken !== null && isAccessTokenFresh(account.accessToken),
});

// Reads, refreshes, and persists via the shared OAuth single-flight loop.
// Single-flight publication into the in-isolate registry is gated on `detach`
// (`waitUntil`) so a short-lived request context without a background anchor
// never publishes a flight that sibling callers could join. Cross-isolate
// siblings still race and recover via `invalid_grant` state re-read. Mirrors
// sub2api `oauth_refresh_api.go:tryRecoverFromRefreshRace` (lines 173-193).
// All other terminal codes (`app_session_terminated`, `invalid_refresh_token`,
// `invalid_client`, `unauthorized_client`, `access_denied`) signal credential
// death under any race scenario and flip to terminal without recovery.
export const acquireClaudeCodeAccessTokenLease = async (
  args: EnsureClaudeCodeAccessTokenArgs,
): Promise<ClaudeCodeAccessTokenLease> => {
  let preloadedAccount = args.initialAccount;

  const result = await resolveOAuthAccessToken<
    ResolvedClaudeCodeEntry,
    MintedClaudeCodeTokens,
    ClaudeCodeAccountCredential
  >({
    key: JSON.stringify(['claude-code', args.upstreamId]),
    force: args.force === true,
    ...(args.signal === undefined ? {} : { signal: args.signal }),
    ...(args.detach === undefined ? {} : { detach: args.detach }),
    ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
    loadAccount: async () => {
      const account = preloadedAccount ?? await (async () => {
        const fresh = await args.repo.getById(args.upstreamId);
        if (!fresh) throw new Error(`Claude Code upstream ${args.upstreamId} not found`);
        return readClaudeCodeUpstreamState(fresh.state).accounts[0];
      })();
      preloadedAccount = undefined;
      if (account.state !== 'active') {
        // Surface the stored health state as `code` so callers distinguish the
        // persisted reason rather than a synthetic OAuth code.
        throw new ClaudeCodeOAuthSessionTerminatedError({ code: account.state, message: account.stateMessage });
      }
      return toOAuthAccountState(account);
    },
    loadForRecovery: async () => {
      const reread = await args.repo.getById(args.upstreamId);
      if (!reread) return null;
      const rereadAccount = readClaudeCodeUpstreamState(reread.state).accounts[0];
      if (rereadAccount.state !== 'active') return null;
      // Setup-token credentials cannot participate in refresh-race recovery;
      // if a concurrent re-import flipped the credential class, let the
      // original error surface.
      if (rereadAccount.tokenKind === 'setup-token') return null;
      return toOAuthAccountState(rereadAccount);
    },
    onUnrefreshable: async state => {
      // Setup-token: the cached access token IS the credential — there is no
      // refresh counterpart to rotate. When still fresh, return it even on
      // `force: true`. When expired or absent, flip to terminal so the
      // operator re-imports.
      if (state.accessToken !== null && state.accessTokenUsable) {
        return { entry: state.accessToken, freshlyMinted: false };
      }
      const message = 'Setup token expired or absent; re-import to recover';
      await flipClaudeCodeAccountToRefreshFailed(args.repo, args.upstreamId, message, {
        reason: 'setup_token_expired',
        oauth_code: null,
      });
      throw new ClaudeCodeOAuthSessionTerminatedError({ code: 'setup_token_expired', message });
    },
    mint: async (refreshToken, _state, flightSignal) => {
      const refreshed = await refreshClaudeCodeAccessToken(refreshToken, args.fetcher, flightSignal);
      const rotatedRefreshToken = refreshed.refresh_token;
      if (typeof rotatedRefreshToken !== 'string' || rotatedRefreshToken === '') {
        throw new Error('Claude Code refresh response missing refresh_token');
      }
      return { ...refreshed, refresh_token: rotatedRefreshToken };
    },
    persist: async (refreshed, state) => {
      const now = new Date().toISOString();
      const newAccessTokenEntry: ClaudeCodeAccessTokenEntry = {
        token: refreshed.access_token,
        expiresAt: Date.now() + refreshed.expires_in * 1000,
        refreshedAt: now,
      };
      // Commit the rotated refresh token and new access token in one state
      // transition so concurrent quota writes survive. A re-import that
      // swapped the credential class in the meantime leaves the account
      // untouched.
      await args.repo.saveState(args.upstreamId, current =>
        replaceSoleAccount(readClaudeCodeUpstreamState(current), stored => (
          stored.tokenKind === 'oauth'
            ? { ...stored, refreshToken: refreshed.refresh_token, accessToken: newAccessTokenEntry }
            : stored
        )));
      logInfo('claude_code_refresh_token_rotated', {
        upstream_id: args.upstreamId,
        account_uuid: state.account.accountUuid,
        expires_in_seconds: refreshed.expires_in,
        refreshed_at: now,
      });
      return { entry: newAccessTokenEntry, tokenKind: 'oauth' };
    },
    isRefreshRaceError: error =>
      error instanceof ClaudeCodeOAuthSessionTerminatedError && error.code === 'invalid_grant',
    onRefreshRaceRecovered: reread => {
      if (reread.refreshToken !== null) {
        logInfo('claude_code_refresh_race_recovered', {
          upstream_id: args.upstreamId,
          account_uuid: reread.account.accountUuid,
          rotated_refresh_token_prefix: reread.refreshToken.slice(0, 6),
        });
      }
    },
    onRefreshError: async (error, state) => {
      if (error instanceof ClaudeCodeOAuthSessionTerminatedError) {
        void state;
        await flipClaudeCodeAccountToRefreshFailed(args.repo, args.upstreamId, error.upstreamMessage, {
          reason: 'oauth_refresh_failed',
          oauth_code: error.code,
        });
      }
    },
  });

  const { entry, tokenKind } = result.entry;
  return {
    entry,
    tokenKind,
    freshlyMinted: result.freshlyMinted,
    authorizationHeader: secret(`Bearer ${entry.token}`),
    invalidate: async () => {
      if (tokenKind !== 'oauth') return;
      await invalidateClaudeCodeAccessToken({
        upstreamId: args.upstreamId,
        repo: args.repo,
        rejectedToken: entry.token,
      });
    },
  };
};

export const ensureClaudeCodeAccessToken = async (
  args: EnsureClaudeCodeAccessTokenArgs,
) => {
  const lease = await acquireClaudeCodeAccessTokenLease(args);
  return { entry: lease.entry, freshlyMinted: lease.freshlyMinted };
};

// Flips the sole account to `refresh_failed`, clearing any cached access token
// and logging the transition. When `onlyIfActive` is true, preserves any prior
// non-active diagnostic state and suppresses the duplicate flip log.
export const flipClaudeCodeAccountToRefreshFailed = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  message: string,
  logFields: Record<string, string | number | boolean | null | undefined>,
  onlyIfActive = false,
): Promise<void> => {
  // Stamped before the write: the mutator is replayed on a lost race and must
  // return the same document each time.
  const flippedAt = new Date().toISOString();
  let previousAccount!: ClaudeCodeAccountCredential;
  await repo.saveState(upstreamId, current => {
    const state = readClaudeCodeUpstreamState(current);
    previousAccount = state.accounts[0];
    if (onlyIfActive && previousAccount.state !== 'active') return state;
    return replaceSoleAccount(state, account => ({
      ...account,
      state: 'refresh_failed',
      stateMessage: message,
      stateUpdatedAt: flippedAt,
      accessToken: null,
    }));
  });
  if (onlyIfActive && previousAccount.state !== 'active') return;
  logWarn('claude_code_account_state_flip', {
    upstream_id: upstreamId,
    account_uuid: previousAccount.accountUuid,
    from_state: previousAccount.state,
    to_state: 'refresh_failed',
    ...logFields,
    message,
  });
};

// Used in 401-retry: compare-and-clear the cached access token without touching
// the refresh token so a delayed 401 cannot evict a newer token minted by a
// concurrent sibling. Returning `current` untouched signals a no-op to the repo.
export const invalidateClaudeCodeAccessToken = async (args: {
  upstreamId: string;
  repo: UpstreamStateRepo;
  rejectedToken: string;
}): Promise<void> => {
  await args.repo.saveState(args.upstreamId, current => {
    const state = readClaudeCodeUpstreamState(current);
    const stored = state.accounts[0];
    if (stored.tokenKind !== 'oauth' || stored.accessToken?.token !== args.rejectedToken) {
      return current;
    }
    return replaceSoleAccount(state, account => ({ ...account, accessToken: null }));
  });
};

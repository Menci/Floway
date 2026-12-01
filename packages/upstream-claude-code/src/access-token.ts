import {
  ClaudeCodeOAuthRequestError,
  ClaudeCodeOAuthSessionTerminatedError,
  refreshClaudeCodeAccessToken,
} from './auth/oauth.ts';
import { logInfo, logWarn } from './log.ts';
import {
  readClaudeCodeUpstreamState,
  replaceSoleAccount,
  type ClaudeCodeAccessTokenEntry,
  type ClaudeCodeAccountCredential,
} from './state.ts';
import type { WorkerScope } from '@floway-dev/pipeline';
import type { Fetcher, UpstreamServices, UpstreamsRepoSlim } from '@floway-dev/upstream';

export type { ClaudeCodeAccessTokenEntry };

// `freshlyMinted` is true when this call drove or coalesced onto an actual
// /v1/oauth/token round-trip and false when a cached entry was returned.
export interface EnsuredAccessToken {
  entry: ClaudeCodeAccessTokenEntry;
  freshlyMinted: boolean;
}

// Refresh window: a cached token within this much of expiry counts as
// already-expired so the next call mints a fresh one rather than racing the
// upstream clock.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

export const isClaudeCodeAccessTokenFresh = (entry: ClaudeCodeAccessTokenEntry): boolean =>
  entry.expiresAt > Date.now() + REFRESH_SKEW_MS;

export interface EnsureClaudeCodeAccessTokenArgs {
  readonly upstreamId: string;
  readonly repo: UpstreamsRepoSlim;
  readonly fetcher: Fetcher;
  readonly force?: boolean;
  readonly failedAccessToken?: string;
  readonly signal?: AbortSignal;
  readonly detach?: (worker: (scope: WorkerScope<UpstreamServices>) => Promise<unknown>) => void;
}

interface ResolveClaudeCodeAccessTokenArgs {
  readonly upstreamId: string;
  readonly repo: UpstreamsRepoSlim;
  readonly resolveFetcher: () => Promise<Fetcher>;
  readonly preloadedAccount?: ClaudeCodeAccountCredential;
  readonly force?: boolean;
  readonly failedAccessToken?: string;
  readonly signal?: AbortSignal;
  readonly detach?: (worker: (scope: WorkerScope<UpstreamServices>) => Promise<unknown>) => void;
}

export type ResolvedClaudeCodeAccessToken =
  | { readonly ok: true; readonly value: EnsuredAccessToken }
  | { readonly ok: false; readonly aborted: true };

interface InFlightRefresh {
  readonly promise: Promise<EnsuredAccessToken>;
  activeWaiters: number;
  reportedToWaitUntil: boolean;
}

// Per-isolate single-flight refresh map keyed solely by upstreamId so concurrent
// data-plane cold starts, 401 retries, and control-plane forced refreshes share
// one OAuth refresh-token rotation instead of racing single-use tokens.
const inFlightRefreshes = new Map<string, InFlightRefresh>();

const raceFlightWithSignal = async (
  flight: InFlightRefresh,
  signal: AbortSignal | undefined,
  detach: EnsureClaudeCodeAccessTokenArgs['detach'],
): Promise<ResolvedClaudeCodeAccessToken> => {
  if (signal?.aborted) {
    return { ok: false, aborted: true };
  }

  flight.activeWaiters += 1;
  if (detach !== undefined) {
    detach(async () => {
      try {
        await flight.promise;
      } catch (error) {
        if (flight.activeWaiters === 0 && !flight.reportedToWaitUntil) {
          flight.reportedToWaitUntil = true;
          throw error;
        }
      }
    });
  }

  if (signal === undefined) {
    return { ok: true, value: await flight.promise };
  }

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<ResolvedClaudeCodeAccessToken>(resolve => {
    onAbort = () => {
      flight.activeWaiters -= 1;
      resolve({ ok: false, aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([
      flight.promise.then((value): ResolvedClaudeCodeAccessToken => ({ ok: true, value })),
      aborted,
    ]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
};

const startDetachedRefreshFlight = (
  upstreamId: string,
  repo: UpstreamsRepoSlim,
  account: ClaudeCodeAccountCredential & { tokenKind: 'oauth' },
  failedAccessToken: string | undefined,
  resolveFetcher: () => Promise<Fetcher>,
): InFlightRefresh => {
  const promise = performOAuthRefreshAndPersist(upstreamId, repo, account, failedAccessToken, resolveFetcher, true);
  // Prevent premature unhandledRejection when the sole caller aborts before the
  // detached worker observes settlement; waiters and detach still observe errors.
  void promise.catch(() => undefined);

  const flight: InFlightRefresh = {
    promise,
    activeWaiters: 0,
    reportedToWaitUntil: false,
  };
  inFlightRefreshes.set(upstreamId, flight);
  const cleanup = () => {
    if (inFlightRefreshes.get(upstreamId) === flight) {
      inFlightRefreshes.delete(upstreamId);
    }
  };
  void promise.then(cleanup, cleanup);
  return flight;
};

export const resolveClaudeCodeAccessToken = async (
  args: ResolveClaudeCodeAccessTokenArgs,
): Promise<ResolvedClaudeCodeAccessToken> => {
  if (args.signal?.aborted) {
    return { ok: false, aborted: true };
  }

  let joinedPriorFlight = false;
  const existing = inFlightRefreshes.get(args.upstreamId);
  if (existing !== undefined) {
    joinedPriorFlight = true;
    const joined = await raceFlightWithSignal(existing, args.signal, args.detach);
    if (!joined.ok) return joined;
    if (args.failedAccessToken === undefined || joined.value.entry.token !== args.failedAccessToken) {
      return joined;
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let account = !joinedPriorFlight && attempt === 0 ? args.preloadedAccount : undefined;
    if (account === undefined) {
      const fresh = await args.repo.getById(args.upstreamId);
      if (!fresh) throw new Error(`Claude Code upstream ${args.upstreamId} not found`);
      account = readClaudeCodeUpstreamState(fresh.state).accounts[0];
    }

    if (account.state !== 'active') {
      throw new ClaudeCodeOAuthSessionTerminatedError({ code: account.state, message: account.stateMessage });
    }

    if (account.tokenKind === 'setup-token') {
      const reusable = account.accessToken !== null
        && isClaudeCodeAccessTokenFresh(account.accessToken)
        && (args.failedAccessToken === undefined || account.accessToken.token !== args.failedAccessToken);
      if (reusable) {
        return { ok: true, value: { entry: account.accessToken!, freshlyMinted: false } };
      }
      const message = 'Setup token expired or absent; re-import to recover';
      await persistTerminalState(args.repo, args.upstreamId, account, {
        reason: 'setup_token_expired',
        message,
        oauthCode: null,
      });
      throw new ClaudeCodeOAuthSessionTerminatedError({ code: 'setup_token_expired', message });
    }

    const tokenMatchesFailed = args.failedAccessToken !== undefined
      && account.accessToken?.token === args.failedAccessToken;
    if (!args.force && !tokenMatchesFailed && account.accessToken !== null && isClaudeCodeAccessTokenFresh(account.accessToken)) {
      return { ok: true, value: { entry: account.accessToken, freshlyMinted: false } };
    }

    if (args.signal?.aborted) {
      return { ok: false, aborted: true };
    }

    const concurrent = inFlightRefreshes.get(args.upstreamId);
    if (concurrent !== undefined) {
      const joined = await raceFlightWithSignal(concurrent, args.signal, args.detach);
      if (!joined.ok) return joined;
      if (args.failedAccessToken === undefined || joined.value.entry.token !== args.failedAccessToken || attempt === 1) {
        return joined;
      }
      continue;
    }

    const flight = startDetachedRefreshFlight(
      args.upstreamId,
      args.repo,
      account,
      args.failedAccessToken,
      args.resolveFetcher,
    );
    return await raceFlightWithSignal(flight, args.signal, args.detach);
  }

  throw new Error(`Claude Code access token resolution exhausted retries for upstream ${args.upstreamId}`);
};

export const ensureClaudeCodeAccessToken = async (
  args: EnsureClaudeCodeAccessTokenArgs,
): Promise<EnsuredAccessToken> => {
  const result = await resolveClaudeCodeAccessToken({
    upstreamId: args.upstreamId,
    repo: args.repo,
    resolveFetcher: async () => args.fetcher,
    ...(args.force === undefined ? {} : { force: args.force }),
    ...(args.failedAccessToken === undefined ? {} : { failedAccessToken: args.failedAccessToken }),
    ...(args.signal === undefined ? {} : { signal: args.signal }),
    ...(args.detach === undefined ? {} : { detach: args.detach }),
  });
  if (!result.ok) {
    throw args.signal?.reason ?? new Error('Claude Code access token refresh wait aborted');
  }
  return result.value;
};

const performOAuthRefreshAndPersist = async (
  upstreamId: string,
  repo: UpstreamsRepoSlim,
  account: ClaudeCodeAccountCredential & { tokenKind: 'oauth' },
  failedAccessToken: string | undefined,
  resolveFetcher: () => Promise<Fetcher>,
  recoveryAllowed: boolean,
): Promise<EnsuredAccessToken> => {
  const fetcher = await resolveFetcher();
  let refreshed;
  try {
    refreshed = await refreshClaudeCodeAccessToken(account.refreshToken, fetcher);
  } catch (error) {
    if (error instanceof ClaudeCodeOAuthSessionTerminatedError) {
      if (error.code === 'invalid_grant' && recoveryAllowed) {
        const recovered = await recoverFromRefreshRace(
          upstreamId,
          repo,
          account.refreshToken,
          failedAccessToken,
          resolveFetcher,
        );
        if (recovered !== null) return recovered;
      }
      await persistTerminalState(repo, upstreamId, account, {
        reason: 'oauth_refresh_failed',
        message: error.upstreamMessage,
        oauthCode: error.code,
      });
    }
    throw error;
  }

  const rotatedRefreshToken = refreshed.refresh_token;
  if (typeof rotatedRefreshToken !== 'string' || rotatedRefreshToken === '') {
    throw new ClaudeCodeOAuthRequestError('Claude Code refresh response missing refresh_token');
  }

  const now = new Date().toISOString();
  const newAccessTokenEntry: ClaudeCodeAccessTokenEntry = {
    token: refreshed.access_token,
    expiresAt: Date.now() + refreshed.expires_in * 1000,
    refreshedAt: now,
  };

  // Commit the rotated refresh token and fresh access token in one CAS write so
  // concurrent quota writes survive and a re-import to setup-token stays untouched.
  await repo.saveState(upstreamId, current =>
    replaceSoleAccount(readClaudeCodeUpstreamState(current), stored => (
      stored.tokenKind === 'oauth'
        ? { ...stored, refreshToken: rotatedRefreshToken, accessToken: newAccessTokenEntry }
        : stored
    )));
  logInfo('claude_code_refresh_token_rotated', {
    upstream_id: upstreamId,
    account_uuid: account.accountUuid,
    expires_in_seconds: refreshed.expires_in,
    refreshed_at: now,
  });
  return { entry: newAccessTokenEntry, freshlyMinted: true };
};

const persistTerminalState = async (
  repo: UpstreamsRepoSlim,
  upstreamId: string,
  previousAccount: ClaudeCodeAccountCredential,
  fields: {
    reason: string;
    message: string;
    oauthCode: string | null;
  },
): Promise<void> => {
  const flippedAt = new Date().toISOString();
  await repo.saveState(upstreamId, current =>
    replaceSoleAccount(readClaudeCodeUpstreamState(current), account => ({
      ...account,
      state: 'refresh_failed',
      stateMessage: fields.message,
      stateUpdatedAt: flippedAt,
      accessToken: null,
    })));
  logWarn('claude_code_account_state_flip', {
    upstream_id: upstreamId,
    account_uuid: previousAccount.accountUuid,
    from_state: previousAccount.state,
    to_state: 'refresh_failed',
    reason: fields.reason,
    oauth_code: fields.oauthCode,
    message: fields.message,
  });
};

// `invalid_grant` can mean either a revoked refresh token or a sibling isolate
// winning the rotation race. Mirrors sub2api `oauth_refresh_api.go:tryRecoverFromRefreshRace`
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/oauth_refresh_api.go#L173-L193
const recoverFromRefreshRace = async (
  upstreamId: string,
  repo: UpstreamsRepoSlim,
  usedRefreshToken: string,
  failedAccessToken: string | undefined,
  resolveFetcher: () => Promise<Fetcher>,
): Promise<EnsuredAccessToken | null> => {
  const reread = await repo.getById(upstreamId);
  if (!reread) return null;
  const rereadAccount = readClaudeCodeUpstreamState(reread.state).accounts[0];
  if (rereadAccount.state !== 'active') return null;
  if (rereadAccount.tokenKind === 'setup-token') return null;
  if (rereadAccount.refreshToken === usedRefreshToken) return null;

  logInfo('claude_code_refresh_race_recovered', {
    upstream_id: upstreamId,
    account_uuid: rereadAccount.accountUuid,
  });
  if (
    rereadAccount.accessToken !== null
    && rereadAccount.accessToken.token !== failedAccessToken
    && isClaudeCodeAccessTokenFresh(rereadAccount.accessToken)
  ) {
    return { entry: rereadAccount.accessToken, freshlyMinted: false };
  }
  return await performOAuthRefreshAndPersist(upstreamId, repo, rereadAccount, failedAccessToken, resolveFetcher, false);
};

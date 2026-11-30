import {
  ClaudeCodeOAuthRefreshError,
  ClaudeCodeOAuthSessionTerminatedError,
  refreshClaudeCodeAccessToken,
} from './auth/oauth.ts';
import { logInfo, logWarn, type LogFields } from './log.ts';
import {
  readClaudeCodeUpstreamState,
  replaceSoleAccount,
  type ClaudeCodeAccessTokenEntry,
  type ClaudeCodeAccountCredential,
} from './state.ts';
import type { WorkerScope } from '@floway-dev/pipeline';
import type { Fetcher, UpstreamsRepoSlim } from '@floway-dev/upstream';

export type { ClaudeCodeAccessTokenEntry };

// Result of `ensureClaudeCodeAccessToken`. `freshlyMinted` is true when
// this call shared in a real /v1/oauth/token round-trip (either drove the
// mint itself, or coalesced onto an in-flight mint kicked off by a
// concurrent caller) and false when a cached entry was returned. It means
// "this call site observed a fresh mint," not "minted recently": if a sibling
// request rotated the refresh-token between our repo read and the cache
// decision, the cache hit branch still reports false even though the cached
// token is genuinely fresh. The 401-retry path uses this to decide whether a
// 401 means the cached token is stale (invalidate + retry) or that the
// credential itself is dead (give up and surface the 401); the false-positive
// case (a sibling just minted) costs at most one harmless invalidate + re-mint.
export interface EnsuredAccessToken {
  entry: ClaudeCodeAccessTokenEntry;
  freshlyMinted: boolean;
}

// Refresh window: a cached token within this much of expiry counts as
// already-expired so the next call mints a fresh one rather than racing the
// upstream clock.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

const isAccessTokenFresh = (entry: ClaudeCodeAccessTokenEntry): boolean =>
  entry.expiresAt > Date.now() + REFRESH_SKEW_MS;

interface InFlightEnsureState {
  readonly controller: AbortController;
  readonly logRef: { current: WorkerScope['log'] | undefined };
  waiters: number;
  phase: 'refreshing' | 'persisting';
  persistencePromise: Promise<void> | null;
  persistenceObserved: boolean;
}

interface InFlightEnsure {
  readonly promise: Promise<EnsuredAccessToken>;
  readonly state: InFlightEnsureState;
}

export type ClaudeCodeInFlightEnsures = Map<string, InFlightEnsure>;

export const createClaudeCodeInFlightEnsures = (): ClaudeCodeInFlightEnsures => new Map();

export interface EnsureClaudeCodeAccessTokenArgs {
  upstreamId: string;
  repo: UpstreamsRepoSlim;
  fetcher: Fetcher;
  // When true, skip the "cached access_token is still fresh" fast-path and
  // always call the OAuth refresh endpoint. The dashboard's Refresh button
  // sets this so the operator sees the row's tokens actually rotate; the
  // data plane leaves it false so a live request served from cache stays
  // cheap. Coalescing keys on `(upstreamId, force)` so a force call never
  // returns a lazy call's cache-hit result and vice versa; concurrent
  // dashboard clicks still collapse to one refresh.
  force?: boolean;
  signal?: AbortSignal;
  log?: WorkerScope['log'];
}

export interface EnsureClaudeCodeAccessTokenInternalArgs extends EnsureClaudeCodeAccessTokenArgs {
  inFlight?: ClaudeCodeInFlightEnsures;
  // Called synchronously inside the waiter's abort handler (while the caller's
  // stage scope is still active) when the last live waiter aborts, handing any
  // trailing post-rotation `saveState` promise to a background lifetime tracker
  // (such as `scope.detach` -> `waitUntil`).
  onOrphanedPersistence?: (persistence: Promise<void>) => void;
}

const emitInfo = (log: WorkerScope['log'] | undefined, event: string, fields: LogFields): void => {
  if (log !== undefined) {
    log.withFields(fields).log(event);
  } else {
    logInfo(event, fields);
  }
};

const emitWarn = (log: WorkerScope['log'] | undefined, event: string, fields: LogFields): void => {
  if (log !== undefined) {
    log.withFields(fields).warn(event);
  } else {
    logWarn(event, fields);
  }
};

// Default coalescing map for direct control-plane callers that do not pass a
// plugin-owned map. Plugin instances construct and bind their own isolated
// map via `createClaudeCodeInFlightEnsures()`.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/oauth_refresh_api.go#L91-L105
const defaultInFlightEnsures = createClaudeCodeInFlightEnsures();

export const ensureClaudeCodeAccessTokenInternal = async (
  args: EnsureClaudeCodeAccessTokenInternalArgs,
): Promise<EnsuredAccessToken> => {
  const { signal, onOrphanedPersistence } = args;
  if (signal?.aborted) {
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'abort',
      message: 'Claude Code OAuth /token request cancelled',
      cause: signal.reason,
    });
  }

  const inFlight = args.inFlight ?? defaultInFlightEnsures;
  const key = `${args.upstreamId}:${args.force ? 'force' : 'lazy'}`;
  let entry = inFlight.get(key);
  if (entry === undefined) {
    const controller = new AbortController();
    const state: InFlightEnsureState = {
      controller,
      logRef: { current: args.log },
      waiters: 0,
      phase: 'refreshing',
      persistencePromise: null,
      persistenceObserved: false,
    };
    const holder: { entry?: InFlightEnsure } = {};
    const promise = ensureClaudeCodeAccessTokenInner(
      { ...args, signal: controller.signal },
      true,
      { inFlight, key, state, entry: () => holder.entry },
    ).finally(() => {
      if (inFlight.get(key) === holder.entry) inFlight.delete(key);
    });
    const created: InFlightEnsure = { promise, state };
    holder.entry = created;
    entry = created;
    inFlight.set(key, entry);
  } else if (args.log !== undefined && entry.state.logRef.current === undefined) {
    // Upgrade an entry started by a non-stage caller (e.g. catalog/scheduled)
    // once a data-plane stage joins it so subsequent logs route to `scope.log`.
    entry.state.logRef.current = args.log;
  }

  const { state: activeState } = entry;
  activeState.waiters += 1;
  if (signal === undefined) {
    try {
      return await entry.promise;
    } finally {
      activeState.waiters -= 1;
    }
  }

  const { promise: aborted, reject: rejectAborted } = Promise.withResolvers<never>();
  let didAbort = false;
  const activeEntry = entry;
  const onAbort = (): void => {
    didAbort = true;
    activeState.waiters -= 1;
    if (activeState.waiters === 0) {
      if (activeState.phase === 'persisting' && activeState.persistencePromise !== null) {
        if (onOrphanedPersistence !== undefined && !activeState.persistenceObserved) {
          activeState.persistenceObserved = true;
          onOrphanedPersistence(activeState.persistencePromise);
        }
      } else {
        if (inFlight.get(key) === activeEntry) inFlight.delete(key);
        if (onOrphanedPersistence !== undefined && !activeState.persistenceObserved) {
          activeState.persistenceObserved = true;
          onOrphanedPersistence(activeEntry.promise.then(
            () => undefined,
            (error: unknown) => {
              if (activeState.phase === 'persisting') throw error;
            },
          ));
        }
        activeState.controller.abort(signal.reason);
      }
    }
    rejectAborted(new ClaudeCodeOAuthRefreshError({
      kind: 'abort',
      message: 'Claude Code OAuth /token request cancelled',
      cause: signal.reason,
    }));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([activeEntry.promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!didAbort) activeState.waiters -= 1;
  }
};

export const ensureClaudeCodeAccessToken = async (
  args: EnsureClaudeCodeAccessTokenArgs,
): Promise<EnsuredAccessToken> => await ensureClaudeCodeAccessTokenInternal(args);

interface EnsureContext {
  readonly inFlight: ClaudeCodeInFlightEnsures;
  readonly key: string;
  readonly state: InFlightEnsureState;
  readonly entry: () => InFlightEnsure | undefined;
}

// Reads, refreshes, and persists. The rotated refresh token and the new
// cached access token are committed together in a single state write; the
// repo applies our change to whatever state it finds, so a quota write or a
// sibling rotation landing in between costs us nothing.
//
// Refresh-race recovery: when the upstream returns `invalid_grant`, it
// might mean either (a) the refresh token is genuinely revoked, or (b) a
// sibling worker raced us, won the rotation, and our copy is now stale.
// `recoverFromRefreshRace` distinguishes by re-reading state and comparing
// the refresh token we used against what is now stored.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/oauth_refresh_api.go#L173-L193
const ensureClaudeCodeAccessTokenInner = async (
  args: EnsureClaudeCodeAccessTokenArgs,
  recoveryAllowed: boolean,
  ctx: EnsureContext,
): Promise<EnsuredAccessToken> => {
  const { state: ensureState, inFlight, key } = ctx;
  const fresh = await args.repo.getById(args.upstreamId);
  if (!fresh) throw new Error(`Claude Code upstream ${args.upstreamId} not found`);
  const state = readClaudeCodeUpstreamState(fresh.state);

  const account = state.accounts[0];
  if (account.state !== 'active') {
    // Surface the stored health state as the `code` so a caller distinguishing
    // by code reflects the persisted reason, not a synthetic OAuth code.
    throw new ClaudeCodeOAuthSessionTerminatedError({ code: account.state, message: account.stateMessage });
  }

  // Setup-token: the cached access token IS the credential — there is no
  // refresh counterpart to rotate. When still fresh, return it. When inside
  // the refresh window, treat as a dead credential: flip to terminal and
  // surface a session-terminated error so the operator re-imports.
  if (account.tokenKind === 'setup-token') {
    if (account.accessToken && isAccessTokenFresh(account.accessToken)) {
      return { entry: account.accessToken, freshlyMinted: false };
    }
    const message = 'Setup token expired or absent; re-import to recover';
    await persistTerminalState(args.repo, args.upstreamId, account, {
      reason: 'setup_token_expired',
      message,
      oauthCode: null,
    }, ensureState.logRef.current);
    throw new ClaudeCodeOAuthSessionTerminatedError({ code: 'setup_token_expired', message });
  }

  if (account.accessToken && isAccessTokenFresh(account.accessToken) && !args.force) {
    return { entry: account.accessToken, freshlyMinted: false };
  }

  if (args.signal?.aborted) {
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'abort',
      message: 'Claude Code OAuth /token request cancelled',
      cause: args.signal.reason,
    });
  }

  let refreshed;
  try {
    refreshed = await refreshClaudeCodeAccessToken(account.refreshToken, args.fetcher, args.signal);
  } catch (error) {
    if (error instanceof ClaudeCodeOAuthSessionTerminatedError) {
      if (error.code === 'invalid_grant' && recoveryAllowed) {
        const recovered = await recoverFromRefreshRace(args, account.refreshToken, ctx);
        if (recovered) return recovered;
      }
      await persistTerminalState(args.repo, args.upstreamId, account, {
        reason: 'oauth_refresh_failed',
        message: error.upstreamMessage,
        oauthCode: error.code,
      }, ensureState.logRef.current);
    }
    throw error;
  }

  const now = new Date().toISOString();
  const newAccessTokenEntry: ClaudeCodeAccessTokenEntry = {
    token: refreshed.access_token,
    expiresAt: Date.now() + refreshed.expires_in * 1000,
    refreshedAt: now,
  };

  // Refresh-token rotation: the new refresh token and the fresh access-token
  // entry land in one state transition. The upstream has already invalidated
  // the token we rotated out, so this write must survive both concurrent quota
  // writes and client cancellations until committed.
  const rotatedRefreshToken = refreshed.refresh_token;
  if (typeof rotatedRefreshToken !== 'string' || rotatedRefreshToken === '') {
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'invalid_response',
      message: 'Claude Code refresh response missing refresh_token',
    });
  }

  const persistRotation = async (): Promise<void> => {
    await args.repo.saveState(args.upstreamId, current =>
      replaceSoleAccount(readClaudeCodeUpstreamState(current), stored => (
        stored.tokenKind === 'oauth'
          ? { ...stored, refreshToken: rotatedRefreshToken, accessToken: newAccessTokenEntry }
          : stored
      )));
    emitInfo(ensureState.logRef.current, 'claude_code_refresh_token_rotated', {
      upstream_id: args.upstreamId,
      account_uuid: account.accountUuid,
      expires_in_seconds: refreshed.expires_in,
      refreshed_at: now,
    });
  };

  ensureState.phase = 'persisting';
  // Retain (or restore after a microtask-cusp abort) the in-flight entry until
  // `saveState` settles so concurrent callers await the committing rotation
  // instead of re-reading the invalidated refresh token.
  const currentEntry = ctx.entry();
  if (currentEntry !== undefined && !inFlight.has(key)) inFlight.set(key, currentEntry);
  const persistence = persistRotation();
  ensureState.persistencePromise = persistence;
  await persistence;
  return { entry: newAccessTokenEntry, freshlyMinted: true };
};

// OAuth errors carry a protocol code. Log it together with the identity
// already read by the caller when it checked the account's active state.
const persistTerminalState = async (
  repo: UpstreamsRepoSlim,
  upstreamId: string,
  previousAccount: ClaudeCodeAccountCredential,
  fields: {
    reason: string;
    message: string;
    oauthCode: string | null;
  },
  log?: WorkerScope['log'],
): Promise<void> => {
  // Stamped before the write: the mutator is replayed on a lost race and must
  // return the same document each time.
  const flippedAt = new Date().toISOString();
  await repo.saveState(upstreamId, current =>
    replaceSoleAccount(readClaudeCodeUpstreamState(current), account => ({
      ...account,
      state: 'refresh_failed',
      stateMessage: fields.message,
      stateUpdatedAt: flippedAt,
      accessToken: null,
    })));
  emitWarn(log, 'claude_code_account_state_flip', {
    upstream_id: upstreamId,
    account_uuid: previousAccount.accountUuid,
    from_state: previousAccount.state,
    to_state: 'refresh_failed',
    reason: fields.reason,
    oauth_code: fields.oauthCode,
    message: fields.message,
  });
};

// `invalid_grant` ambiguity: dead refresh token, or a sibling worker raced
// us and we hold the rotated-out copy. Re-read state and compare. The
// "sibling rotated but no cached access token yet" subcase (e.g. a
// concurrent `invalidateClaudeCodeAccessToken` cleared it) re-enters the
// refresh flow once with the fresh RT in hand; the depth guard prevents
// runaway recursion if recovery itself observes a stale view.
const recoverFromRefreshRace = async (
  args: EnsureClaudeCodeAccessTokenArgs,
  usedRefreshToken: string,
  ctx: EnsureContext,
): Promise<EnsuredAccessToken | null> => {
  const reread = await args.repo.getById(args.upstreamId);
  if (!reread) return null;
  const rereadState = readClaudeCodeUpstreamState(reread.state);
  const rereadAccount = rereadState.accounts[0];
  if (rereadAccount.state !== 'active') return null;
  if (rereadAccount.tokenKind === 'setup-token') return null;
  if (rereadAccount.refreshToken === usedRefreshToken) return null;
  emitInfo(ctx.state.logRef.current, 'claude_code_refresh_race_recovered', {
    upstream_id: args.upstreamId,
    account_uuid: rereadAccount.accountUuid,
  });
  if (rereadAccount.accessToken && isAccessTokenFresh(rereadAccount.accessToken)) {
    return { entry: rereadAccount.accessToken, freshlyMinted: false };
  }
  return await ensureClaudeCodeAccessTokenInner(args, false, ctx);
};

// Used in 401-retry: clear the cached access token without touching the
// refresh token, so the next call mints a fresh one. An account whose slot is
// already empty is returned untouched, which the repo reads as "nothing to do".
export const invalidateClaudeCodeAccessToken = async (args: {
  upstreamId: string;
  repo: UpstreamsRepoSlim;
}): Promise<void> => {
  await args.repo.saveState(args.upstreamId, current => {
    const state = readClaudeCodeUpstreamState(current);
    if (state.accounts[0].accessToken === null) return state;
    return replaceSoleAccount(state, account => ({ ...account, accessToken: null }));
  });
};

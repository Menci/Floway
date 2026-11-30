import { parseChatGPTIdTokenPlanType } from './auth/jwt.ts';
import { ChatGPTOAuthRequestError, ChatGPTOAuthSessionTerminatedError, chatgptTokenExpiresAt, refreshChatGPTAccessToken } from './auth/oauth.ts';
import { findChatGPTAccountIndex, readChatGPTUpstreamState, replaceChatGPTAccount, type ChatGPTAccessTokenEntry } from './state.ts';
import type { WorkerScope } from '@floway-dev/pipeline';
import { getUpstreamRuntimeRepo, UpstreamGoneError, type Fetcher, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

export type { ChatGPTAccessTokenEntry };

export type ChatGPTAccessTokenLogger = WorkerScope['log'];

export interface ChatGPTAccessTokenStoreOptions {
  readonly repo?: () => UpstreamRuntimeRepo;
  readonly log?: ChatGPTAccessTokenLogger | undefined;
}

export interface EnsureChatGPTAccessTokenOptions extends ChatGPTAccessTokenStoreOptions {
  readonly signal?: AbortSignal | undefined;
}

// An access-only credential has no refresh token, so there is nothing to
// re-mint from. Distinct from a session termination: the credential was never
// renewable, and the only recovery is a re-import.
export class ChatGPTAccessOnlyCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatGPTAccessOnlyCredentialError';
  }
}

// Refresh window: a renewable credential's cached token within this much of
// expiry counts as already-expired so the next call mints a fresh one rather
// than racing the upstream clock. Matches the data-plane's pre-call freshness
// gate.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

// An access-only credential gets no skew — spending the last five minutes of
// a bearer it cannot replace is strictly better than discarding it — and an
// unknown expiry reads as usable, because the upstream's rejection is the only
// expiry signal such a credential has. For a renewable credential the same
// unknown expiry reads as unusable instead: it can just mint a new one, and a
// token of unknown remaining life is not worth a request.
export const isChatGPTAccessTokenUsable = (entry: ChatGPTAccessTokenEntry, renewable: boolean): boolean => {
  if (entry.expiresAt === null) return !renewable;
  return entry.expiresAt > Date.now() + (renewable ? REFRESH_SKEW_MS : 0);
};

export interface ChatGPTPlanObservation {
  planType: string;
  observedAt?: string;
}

export const chatgptPlanObservation = (entry: ChatGPTAccessTokenEntry | null | undefined): ChatGPTPlanObservation | null =>
  entry?.planType === undefined
    ? null
    : { planType: entry.planType, observedAt: entry.planObservedAt ?? entry.refreshedAt };

const observationTime = (observation: ChatGPTPlanObservation): number => {
  const parsed = observation.observedAt === undefined ? Number.NaN : Date.parse(observation.observedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

const latestPlanObservation = (
  first: ChatGPTPlanObservation | null,
  second: ChatGPTPlanObservation | null,
  fallback: ChatGPTPlanObservation | undefined,
): ChatGPTPlanObservation | null => {
  const observations = [first, second, fallback ?? null]
    .filter((value): value is ChatGPTPlanObservation => value !== null);
  if (observations.length === 0) return null;
  return observations.reduce((latest, candidate) =>
    observationTime(candidate) > observationTime(latest) ? candidate : latest);
};

const mergeChatGPTAccessTokenEntry = (
  incoming: ChatGPTAccessTokenEntry,
  current: ChatGPTAccessTokenEntry | null | undefined,
  fallbackPlan: ChatGPTPlanObservation | undefined,
): ChatGPTAccessTokenEntry => {
  const incomingTime = Date.parse(incoming.refreshedAt);
  const currentTime = current === null || current === undefined ? Number.NEGATIVE_INFINITY : Date.parse(current.refreshedAt);
  const token = Number.isFinite(currentTime) && (!Number.isFinite(incomingTime) || currentTime >= incomingTime)
    ? current!
    : incoming;
  const plan = latestPlanObservation(chatgptPlanObservation(incoming), chatgptPlanObservation(current), fallbackPlan);
  const { planType: _planType, planObservedAt: _planObservedAt, ...tokenFields } = token;
  return plan === null
    ? tokenFields
    : {
        ...tokenFields,
        planType: plan.planType,
        ...(plan.observedAt === undefined ? {} : { planObservedAt: plan.observedAt }),
      };
};

interface PersistChatGPTAccessTokenOptions extends ChatGPTAccessTokenStoreOptions {
  upstreamId: string;
  accountId: string | null;
  entry: ChatGPTAccessTokenEntry | null;
  where: string;
  fallbackPlan?: ChatGPTPlanObservation | undefined;
}

// The whole change is expressed against the state the repo hands us, so a
// write that loses its race is simply replayed against the winner's document
// and both changes survive. Storage failures propagate so the request path
// surfaces them rather than silently running on a stale cached token.
const persistAccessToken = async (opts: PersistChatGPTAccessTokenOptions): Promise<ChatGPTAccessTokenEntry | null> => {
  const resolveRepo = opts.repo ?? getUpstreamRuntimeRepo;
  // The mutator is replayed on a lost race, so the diagnostic is recorded and
  // emitted once afterwards rather than logged from inside it.
  let accountMissing = false;
  let effectiveEntry = opts.entry;
  try {
    await resolveRepo().upstreams.saveState(opts.upstreamId, current => {
      const state = readChatGPTUpstreamState(current);
      const idx = findChatGPTAccountIndex(state, opts.accountId);
      if (idx < 0) {
        accountMissing = true;
        return current;
      }
      accountMissing = false;
      // Invalidating an already-null slot has nothing to write — the case where
      // a 401 retry races a concurrent refresh that already cleared the token.
      if (opts.entry === null && state.accounts[idx].accessToken === null) return current;
      effectiveEntry = opts.entry === null
        ? null
        : mergeChatGPTAccessTokenEntry(opts.entry, state.accounts[idx].accessToken, opts.fallbackPlan);
      if (JSON.stringify(effectiveEntry) === JSON.stringify(state.accounts[idx].accessToken)) return current;
      return replaceChatGPTAccount(state, idx, account => ({ ...account, accessToken: effectiveEntry }));
    });
  } catch (err) {
    // A minted access token is bookkeeping the next request re-derives, so an
    // operator deleting the upstream mid-request is not worth failing that
    // request over. Every other storage failure still propagates.
    if (!(err instanceof UpstreamGoneError)) throw err;
    opts.log?.withFields({ upstreamId: opts.upstreamId, where: opts.where }).warn('ChatGPT upstream disappeared mid-request');
    return effectiveEntry;
  }
  if (accountMissing) {
    opts.log?.withFields({ upstreamId: opts.upstreamId, accountId: opts.accountId, where: opts.where }).warn('ChatGPT account not found in upstream');
  }
  return effectiveEntry;
};

export const putChatGPTAccessToken = async (
  upstreamId: string,
  accountId: string | null,
  entry: ChatGPTAccessTokenEntry,
  fallbackPlan?: ChatGPTPlanObservation,
  options?: ChatGPTAccessTokenStoreOptions,
): Promise<ChatGPTAccessTokenEntry> =>
  (await persistAccessToken({ upstreamId, accountId, entry, where: 'putChatGPTAccessToken', fallbackPlan, ...options })) ?? entry;

export const invalidateChatGPTAccessToken = async (
  upstreamId: string,
  accountId: string | null,
  expectedToken?: string,
  options?: ChatGPTAccessTokenStoreOptions,
): Promise<ChatGPTAccessTokenEntry | null> => {
  if (expectedToken === undefined) {
    return await persistAccessToken({ upstreamId, accountId, entry: null, where: 'invalidateChatGPTAccessToken', ...options });
  }
  const resolveRepo = options?.repo ?? getUpstreamRuntimeRepo;
  let retained: ChatGPTAccessTokenEntry | null = null;
  await resolveRepo().upstreams.saveState(upstreamId, current => {
    const state = readChatGPTUpstreamState(current);
    const idx = findChatGPTAccountIndex(state, accountId);
    if (idx < 0) throw new Error(`invalidateChatGPTAccessToken: ChatGPT account ${accountId} not found in upstream ${upstreamId}`);
    const entry = state.accounts[idx].accessToken;
    if (entry !== null && entry.token !== expectedToken) {
      retained = entry;
      return current;
    }
    if (entry === null) return current;
    return replaceChatGPTAccount(state, idx, account => ({ ...account, accessToken: null }));
  });
  return retained;
};

interface InFlightEnsureState {
  phase: 'refreshing' | 'persisting';
  activeWaiters: number;
  persistenceObserved: boolean;
}

interface InFlightEnsure {
  readonly promise: Promise<ChatGPTAccessTokenEntry>;
  readonly controller: AbortController;
  readonly state: InFlightEnsureState;
}

export type ChatGPTInFlightEnsureMap = Map<string, InFlightEnsure>;

export const createChatGPTInFlightEnsures = (): ChatGPTInFlightEnsureMap => new Map();

export interface EnsureChatGPTAccessTokenManagedOptions extends EnsureChatGPTAccessTokenOptions {
  readonly inFlight?: ChatGPTInFlightEnsureMap | undefined;
  readonly onOrphanedPersistence?: ((persistence: Promise<void>) => void) | undefined;
}

// Default coalescing map for standalone / module-level callers that do not
// supply a plugin-scoped map. On a cold start N requests on the same isolate
// would all see `accessToken === null` and each POST /oauth/token; the upstream
// rotates on every call so only one survives and the rest fall into
// `recoverFromRefreshRace`, burning N round-trips for one usable token.
// Key includes `force` so a dashboard `force: true` click never rides on a
// concurrent lazy call's cache-hit result (and vice versa); concurrent forces
// still collapse.
const defaultInFlightEnsures: ChatGPTInFlightEnsureMap = createChatGPTInFlightEnsures();

const awaitCoalescedEnsure = async (
  entry: InFlightEnsure,
  signal: AbortSignal | undefined,
  onOrphanedPersistence: ((persistence: Promise<void>) => void) | undefined,
): Promise<ChatGPTAccessTokenEntry> => {
  if (signal === undefined) {
    entry.state.activeWaiters += 1;
    try {
      return await entry.promise;
    } finally {
      entry.state.activeWaiters -= 1;
    }
  }
  if (signal.aborted) {
    throw new ChatGPTOAuthRequestError({ kind: 'abort', cause: signal.reason });
  }
  entry.state.activeWaiters += 1;
  let decremented = false;
  const releaseWaiter = (abortReason?: unknown, aborted = false): void => {
    if (decremented) return;
    decremented = true;
    entry.state.activeWaiters -= 1;
    if (aborted && entry.state.activeWaiters === 0) {
      if (entry.state.phase === 'refreshing') {
        entry.controller.abort(abortReason);
        if (!entry.state.persistenceObserved && onOrphanedPersistence !== undefined) {
          entry.state.persistenceObserved = true;
          onOrphanedPersistence(entry.promise.then(
            () => undefined,
            error => {
              if (entry.state.phase === 'persisting') throw error;
            },
          ));
        }
      } else if (!entry.state.persistenceObserved && onOrphanedPersistence !== undefined) {
        entry.state.persistenceObserved = true;
        onOrphanedPersistence(entry.promise.then(() => undefined));
      }
    }
  };
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<ChatGPTAccessTokenEntry>((resolve, reject) => {
      onAbort = (): void => {
        releaseWaiter(signal.reason, true);
        reject(new ChatGPTOAuthRequestError({ kind: 'abort', cause: signal.reason }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(resolve, reject);
    });
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    releaseWaiter();
  }
};

export const ensureChatGPTAccessTokenManaged = async (
  upstreamId: string,
  accountId: string | null,
  mint: (
    refreshToken: string,
    signal: AbortSignal | undefined,
    markPersisting: () => void,
  ) => Promise<ChatGPTAccessTokenEntry>,
  force = false,
  options?: EnsureChatGPTAccessTokenManagedOptions,
): Promise<ChatGPTAccessTokenEntry> => {
  const inFlight = options?.inFlight ?? defaultInFlightEnsures;
  // `null` is a legitimate account id, so the key has to keep it distinct from
  // the string "null" a template would produce.
  const key = JSON.stringify([upstreamId, accountId, force]);
  while (true) {
    if (options?.signal?.aborted) {
      throw new ChatGPTOAuthRequestError({ kind: 'abort', cause: options.signal.reason });
    }
    const existing = inFlight.get(key);
    if (existing !== undefined) {
      try {
        return await awaitCoalescedEnsure(existing, options?.signal, options?.onOrphanedPersistence);
      } catch (error) {
        if (
          existing.controller.signal.aborted
          && error instanceof ChatGPTOAuthRequestError
          && error.httpError.kind === 'abort'
          && !options?.signal?.aborted
        ) {
          continue;
        }
        throw error;
      }
    }
    const controller = new AbortController();
    const hasSignal = options?.signal !== undefined;
    const state: InFlightEnsureState = {
      phase: 'refreshing',
      activeWaiters: 0,
      persistenceObserved: false,
    };
    const markPersisting = (): void => {
      state.phase = 'persisting';
    };
    const promise = (async () => {
      try {
        return await ensureChatGPTAccessTokenInner(upstreamId, accountId, mint, markPersisting, true, force, {
          ...options,
          signal: hasSignal ? controller.signal : undefined,
        });
      } finally {
        if (inFlight.get(key)?.controller === controller) inFlight.delete(key);
      }
    })();
    const entry: InFlightEnsure = { promise, controller, state };
    inFlight.set(key, entry);
    return await awaitCoalescedEnsure(entry, options?.signal, options?.onOrphanedPersistence);
  }
};

export const ensureChatGPTAccessToken = async (
  upstreamId: string,
  accountId: string | null,
  mint: (refreshToken: string, signal?: AbortSignal) => Promise<ChatGPTAccessTokenEntry>,
  // When true, skip the "cached access_token is still fresh" fast-path and
  // always mint a fresh one. Dashboard's Refresh button sets this so the
  // operator sees the row's tokens actually rotate; the data plane leaves
  // it false so a live request served from cache stays cheap.
  force = false,
  options?: EnsureChatGPTAccessTokenOptions,
): Promise<ChatGPTAccessTokenEntry> =>
  await ensureChatGPTAccessTokenManaged(
    upstreamId,
    accountId,
    (refreshToken, signal) => signal === undefined ? mint(refreshToken) : mint(refreshToken, signal),
    force,
    options,
  );

const ensureChatGPTAccessTokenInner = async (
  upstreamId: string,
  accountId: string | null,
  mint: (
    refreshToken: string,
    signal: AbortSignal | undefined,
    markPersisting: () => void,
  ) => Promise<ChatGPTAccessTokenEntry>,
  markPersisting: () => void,
  recoveryAllowed: boolean,
  force: boolean,
  options: EnsureChatGPTAccessTokenOptions,
): Promise<ChatGPTAccessTokenEntry> => {
  const resolveRepo = options.repo ?? getUpstreamRuntimeRepo;
  const fresh = await resolveRepo().upstreams.getById(upstreamId);
  if (!fresh) throw new Error(`ChatGPT upstream ${upstreamId} not found`);
  const state = readChatGPTUpstreamState(fresh.state);
  const account = state.accounts.find(a => a.chatgptAccountId === accountId);
  if (!account) throw new Error(`ChatGPT account ${accountId} not found in upstream ${upstreamId}`);
  const renewable = account.refresh_token !== null;
  if (account.accessToken && isChatGPTAccessTokenUsable(account.accessToken, renewable) && !force) {
    return account.accessToken;
  }
  // Nothing left to try for an access-only credential: the bearer in hand is
  // all there is, and it is either expired or absent. Say which, because the
  // operator's fix is the same but the reason changes what they check.
  if (account.refresh_token === null) {
    if (force) {
      throw new ChatGPTAccessOnlyCredentialError('ChatGPT access-only credentials cannot be refreshed; re-import the credential');
    }
    if (account.accessToken !== null && account.accessToken.expiresAt !== null && account.accessToken.expiresAt <= Date.now()) {
      throw new ChatGPTAccessOnlyCredentialError('ChatGPT access token has expired and cannot be refreshed; re-import the credential');
    }
    throw new ChatGPTAccessOnlyCredentialError('ChatGPT access-only credential has no usable access token; re-import the credential');
  }

  const refreshToken = account.refresh_token;
  let minted;
  try {
    if (options.signal?.aborted) {
      throw new ChatGPTOAuthRequestError({ kind: 'abort', cause: options.signal.reason });
    }
    minted = await mint(refreshToken, options.signal, markPersisting);
  } catch (err) {
    if (err instanceof ChatGPTOAuthSessionTerminatedError && err.code === 'invalid_grant' && recoveryAllowed) {
      const recovered = await recoverFromRefreshRace(upstreamId, accountId, refreshToken, mint, markPersisting, options);
      if (recovered) return recovered;
    }
    throw err;
  }
  markPersisting();
  return (await persistAccessToken({
    upstreamId,
    accountId,
    entry: minted,
    where: 'ensureChatGPTAccessToken',
    fallbackPlan: chatgptPlanObservation(account.accessToken) ?? undefined,
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    log: options.log,
  })) ?? minted;
};

// `invalid_grant` ambiguity: dead refresh token, or a sibling worker raced
// us and we hold the rotated-out copy. Re-read state for the same
// `accountId` slot and compare. The "sibling rotated but no cached access
// token yet" subcase (e.g. a concurrent `invalidateChatGPTAccessToken`
// cleared it) re-enters the refresh flow once with the fresh RT in hand;
// the depth guard prevents runaway recursion if recovery itself observes a
// stale view. Returns `null` when the original error should be re-raised as
// a real session termination.
// Mirrors sub2api `oauth_refresh_api.go:tryRecoverFromRefreshRace`.
const recoverFromRefreshRace = async (
  upstreamId: string,
  accountId: string | null,
  usedRefreshToken: string,
  mint: (
    refreshToken: string,
    signal: AbortSignal | undefined,
    markPersisting: () => void,
  ) => Promise<ChatGPTAccessTokenEntry>,
  markPersisting: () => void,
  options: EnsureChatGPTAccessTokenOptions,
): Promise<ChatGPTAccessTokenEntry | null> => {
  const resolveRepo = options.repo ?? getUpstreamRuntimeRepo;
  const reread = await resolveRepo().upstreams.getById(upstreamId);
  if (!reread) return null;
  const rereadState = readChatGPTUpstreamState(reread.state);
  const rereadAccount = rereadState.accounts.find(a => a.chatgptAccountId === accountId);
  if (!rereadAccount) return null;
  if (rereadAccount.state !== 'active') return null;
  if (rereadAccount.refresh_token === usedRefreshToken) return null;
  options.log?.withFields({ upstreamId, accountId }).log('ChatGPT refresh-race recovered: sibling rotated, using their access token');
  if (rereadAccount.accessToken && isChatGPTAccessTokenUsable(rereadAccount.accessToken, rereadAccount.refresh_token !== null)) {
    return rereadAccount.accessToken;
  }
  // Sibling rotated the refresh token but no usable access token sits in
  // state — most likely an `invalidateChatGPTAccessToken` ran between the
  // sibling's rotation and our re-read. Re-enter the refresh flow once with
  // the live RT; the re-entrant call sees the rotated row and goes straight
  // through the standard mint path. The depth guard suppresses a second
  // recovery attempt — if `invalid_grant` strikes again the refresh token
  // really is dead and we want the terminal flip.
  return await ensureChatGPTAccessTokenInner(upstreamId, accountId, mint, markPersisting, false, false, options);
};

// Mints a fresh access token via /oauth/token and routes the rotated
// refresh_token through the caller's persistence hook. Awaiting the rotation
// persistence (rather than fire-and-forget) is deliberate: under concurrent
// rotations each call's new refresh_token must reach the hook before the
// next attempt reads state, otherwise an unhandled rejection can swallow the
// rotated token and the upstream eventually returns app_session_terminated.
export const mintChatGPTAccessToken = async (
  refreshToken: string,
  fetcher: Fetcher,
  persistRefreshTokenRotation: (newRefreshToken: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<ChatGPTAccessTokenEntry> => {
  const tokens = await refreshChatGPTAccessToken(refreshToken, fetcher, signal);
  await persistRefreshTokenRotation(tokens.refresh_token);
  const planType = tokens.id_token === undefined ? undefined : parseChatGPTIdTokenPlanType(tokens.id_token);
  const refreshedAt = new Date().toISOString();
  return {
    token: tokens.access_token,
    expiresAt: chatgptTokenExpiresAt(tokens.expires_in),
    refreshedAt,
    ...(planType === undefined ? {} : { planType, planObservedAt: refreshedAt }),
  };
};

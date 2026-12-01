import { parseChatGPTIdTokenPlanType } from './auth/jwt.ts';
import {
  ChatGPTOAuthRequestError,
  ChatGPTOAuthSessionTerminatedError,
  chatgptTokenExpiresAt,
  refreshChatGPTAccessToken,
} from './auth/oauth.ts';
import {
  findChatGPTAccountIndex,
  persistChatGPTRefreshTokenRotation,
  persistChatGPTTerminalState,
  readChatGPTUpstreamState,
  replaceChatGPTAccount,
  type ChatGPTAccessTokenEntry,
  type ChatGPTAccountCredential,
} from './state.ts';
import type { WorkerScope } from '@floway-dev/pipeline';
import { UpstreamGoneError, type Fetcher, type UpstreamServices, type UpstreamsRepoSlim } from '@floway-dev/upstream';

export type { ChatGPTAccessTokenEntry };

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
// than racing the upstream clock.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

// An access-only credential gets no skew — spending the last five minutes of
// a bearer it cannot replace is strictly better than discarding it — and an
// unknown expiry reads as usable, because the upstream's rejection is the only
// expiry signal such a credential has. For a renewable credential the same
// unknown expiry reads as unusable instead.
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

interface PersistChatGPTAccessTokenOptions {
  readonly repo: UpstreamsRepoSlim;
  readonly upstreamId: string;
  readonly accountId: string | null;
  readonly entry: ChatGPTAccessTokenEntry | null;
  readonly where: string;
  readonly fallbackPlan?: ChatGPTPlanObservation | undefined;
}

const persistAccessToken = async (opts: PersistChatGPTAccessTokenOptions): Promise<ChatGPTAccessTokenEntry | null> => {
  let accountMissing = false;
  let effectiveEntry = opts.entry;
  try {
    await opts.repo.saveState(opts.upstreamId, current => {
      const state = readChatGPTUpstreamState(current);
      const idx = findChatGPTAccountIndex(state, opts.accountId);
      if (idx < 0) {
        accountMissing = true;
        return current;
      }
      accountMissing = false;
      if (opts.entry === null && state.accounts[idx]!.accessToken === null) return current;
      effectiveEntry = opts.entry === null
        ? null
        : mergeChatGPTAccessTokenEntry(opts.entry, state.accounts[idx]!.accessToken, opts.fallbackPlan);
      if (JSON.stringify(effectiveEntry) === JSON.stringify(state.accounts[idx]!.accessToken)) return current;
      return replaceChatGPTAccount(state, idx, account => ({ ...account, accessToken: effectiveEntry }));
    });
  } catch (err) {
    if (!(err instanceof UpstreamGoneError)) throw err;
    console.warn(`${opts.where}: ChatGPT upstream ${opts.upstreamId} disappeared mid-request`);
    return effectiveEntry;
  }
  if (accountMissing) {
    console.warn(`${opts.where}: ChatGPT account ${opts.accountId} not found in upstream ${opts.upstreamId}`);
  }
  return effectiveEntry;
};

export const putChatGPTAccessToken = async (
  repo: UpstreamsRepoSlim,
  upstreamId: string,
  accountId: string | null,
  entry: ChatGPTAccessTokenEntry,
  fallbackPlan?: ChatGPTPlanObservation,
): Promise<ChatGPTAccessTokenEntry> =>
  (await persistAccessToken({ repo, upstreamId, accountId, entry, where: 'putChatGPTAccessToken', fallbackPlan })) ?? entry;

// Clears the cached access token when it matches `expectedToken` (or
// unconditionally when omitted). Only returns a retained replacement token if
// that token is still usable — an already-expired retained token is cleared
// and `null` is returned so callers refresh instead of reusing an expired token.
export const invalidateChatGPTAccessToken = async (
  repo: UpstreamsRepoSlim,
  upstreamId: string,
  accountId: string | null,
  expectedToken?: string,
): Promise<ChatGPTAccessTokenEntry | null> => {
  if (expectedToken === undefined) {
    return await persistAccessToken({ repo, upstreamId, accountId, entry: null, where: 'invalidateChatGPTAccessToken' });
  }
  let retained: ChatGPTAccessTokenEntry | null = null;
  await repo.saveState(upstreamId, current => {
    const state = readChatGPTUpstreamState(current);
    const idx = findChatGPTAccountIndex(state, accountId);
    if (idx < 0) throw new Error(`invalidateChatGPTAccessToken: ChatGPT account ${accountId} not found in upstream ${upstreamId}`);
    const account = state.accounts[idx]!;
    const entry = account.accessToken;
    retained = null;
    if (entry === null) return current;
    if (entry.token !== expectedToken && isChatGPTAccessTokenUsable(entry, account.refresh_token !== null)) {
      retained = entry;
      return current;
    }
    return replaceChatGPTAccount(state, idx, currentAccount => ({ ...currentAccount, accessToken: null }));
  });
  return retained;
};

export interface EnsureChatGPTAccessTokenArgs {
  readonly upstreamId: string;
  readonly accountId: string | null;
  readonly repo: UpstreamsRepoSlim;
  readonly fetcher: Fetcher;
  readonly force?: boolean;
  readonly failedAccessToken?: string;
  readonly fallbackPlan?: ChatGPTPlanObservation;
  readonly signal?: AbortSignal;
  readonly detach?: (worker: (scope: WorkerScope<UpstreamServices>) => Promise<unknown>) => void;
}

interface ResolveChatGPTAccessTokenArgs {
  readonly upstreamId: string;
  readonly accountId: string | null;
  readonly repo: UpstreamsRepoSlim;
  readonly resolveFetcher: () => Promise<Fetcher>;
  readonly preloadedAccount?: ChatGPTAccountCredential;
  readonly force?: boolean;
  readonly failedAccessToken?: string;
  readonly fallbackPlan?: ChatGPTPlanObservation;
  readonly signal?: AbortSignal;
  readonly detach?: (worker: (scope: WorkerScope<UpstreamServices>) => Promise<unknown>) => void;
}

export type ResolvedChatGPTAccessToken =
  | { readonly ok: true; readonly value: ChatGPTAccessTokenEntry }
  | { readonly ok: false; readonly aborted: true };

interface InFlightRefresh {
  readonly accountId: string | null;
  readonly promise: Promise<ChatGPTAccessTokenEntry>;
  activeWaiters: number;
  reportedToWaitUntil: boolean;
}

// Per-isolate single-flight refresh map keyed ONLY by upstreamId (not by
// `force`), unifying data-plane cold starts, 401 retries, and control-plane
// forced refreshes onto one OAuth refresh-token rotation.
const inFlightRefreshes = new Map<string, InFlightRefresh>();

const raceFlightWithSignal = async (
  flight: InFlightRefresh,
  signal: AbortSignal | undefined,
  detach: EnsureChatGPTAccessTokenArgs['detach'],
): Promise<ResolvedChatGPTAccessToken> => {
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
  const aborted = new Promise<ResolvedChatGPTAccessToken>(resolve => {
    onAbort = () => {
      flight.activeWaiters -= 1;
      resolve({ ok: false, aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([
      flight.promise.then((value): ResolvedChatGPTAccessToken => ({ ok: true, value })),
      aborted,
    ]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
};

const startDetachedRefreshFlight = (args: {
  readonly upstreamId: string;
  readonly accountId: string | null;
  readonly repo: UpstreamsRepoSlim;
  readonly refreshToken: string;
  readonly failedAccessToken: string | undefined;
  readonly fallbackPlan: ChatGPTPlanObservation | undefined;
  readonly resolveFetcher: () => Promise<Fetcher>;
}): InFlightRefresh => {
  const promise = performOAuthRefreshAndPersist(
    args.upstreamId,
    args.accountId,
    args.repo,
    args.refreshToken,
    args.failedAccessToken,
    args.fallbackPlan,
    args.resolveFetcher,
    true,
  );
  // Prevent premature unhandledRejection when the sole waiter aborts before the
  // detached worker observes settlement; waiters and detach still observe errors.
  void promise.catch(() => undefined);

  const flight: InFlightRefresh = {
    accountId: args.accountId,
    promise,
    activeWaiters: 0,
    reportedToWaitUntil: false,
  };
  inFlightRefreshes.set(args.upstreamId, flight);
  const cleanup = () => {
    if (inFlightRefreshes.get(args.upstreamId) === flight) {
      inFlightRefreshes.delete(args.upstreamId);
    }
  };
  void promise.then(cleanup, cleanup);
  return flight;
};

export const resolveChatGPTAccessToken = async (
  args: ResolveChatGPTAccessTokenArgs,
): Promise<ResolvedChatGPTAccessToken> => {
  if (args.signal?.aborted) {
    return { ok: false, aborted: true };
  }

  let joinedPriorFlight = false;
  const existing = inFlightRefreshes.get(args.upstreamId);
  if (existing !== undefined && existing.accountId === args.accountId) {
    joinedPriorFlight = true;
    const joined = await raceFlightWithSignal(existing, args.signal, args.detach);
    if (!joined.ok) return joined;
    if (
      (args.failedAccessToken === undefined || joined.value.token !== args.failedAccessToken)
      && isChatGPTAccessTokenUsable(joined.value, true)
    ) {
      return joined;
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let account = !joinedPriorFlight && attempt === 0 ? args.preloadedAccount : undefined;
    if (account === undefined) {
      const fresh = await args.repo.getById(args.upstreamId);
      if (!fresh) throw new Error(`ChatGPT upstream ${args.upstreamId} not found`);
      const state = readChatGPTUpstreamState(fresh.state);
      account = state.accounts.find(entry => entry.chatgptAccountId === args.accountId);
      if (!account) throw new Error(`ChatGPT account ${args.accountId} not found in upstream ${args.upstreamId}`);
    }

    if (account.state !== 'active') {
      throw new ChatGPTOAuthSessionTerminatedError({
        code: account.state,
        message: account.state_message ?? `ChatGPT upstream is ${account.state}`,
      });
    }

    const renewable = account.refresh_token !== null;
    const tokenMatchesFailed = args.failedAccessToken !== undefined
      && account.accessToken?.token === args.failedAccessToken;
    if (
      !args.force
      && !tokenMatchesFailed
      && account.accessToken !== null
      && isChatGPTAccessTokenUsable(account.accessToken, renewable)
    ) {
      return { ok: true, value: account.accessToken };
    }

    if (account.refresh_token === null) {
      if (args.force) {
        throw new ChatGPTAccessOnlyCredentialError('ChatGPT access-only credentials cannot be refreshed; re-import the credential');
      }
      if (account.accessToken !== null && account.accessToken.expiresAt !== null && account.accessToken.expiresAt <= Date.now()) {
        throw new ChatGPTAccessOnlyCredentialError('ChatGPT access token has expired and cannot be refreshed; re-import the credential');
      }
      throw new ChatGPTAccessOnlyCredentialError('ChatGPT access-only credential has no usable access token; re-import the credential');
    }

    if (args.signal?.aborted) {
      return { ok: false, aborted: true };
    }

    const concurrent = inFlightRefreshes.get(args.upstreamId);
    if (concurrent !== undefined && concurrent.accountId === args.accountId) {
      const joined = await raceFlightWithSignal(concurrent, args.signal, args.detach);
      if (!joined.ok) return joined;
      const usable = (args.failedAccessToken === undefined || joined.value.token !== args.failedAccessToken)
        && isChatGPTAccessTokenUsable(joined.value, true);
      if (usable || attempt === 1) {
        return joined;
      }
      continue;
    }

    const flight = startDetachedRefreshFlight({
      upstreamId: args.upstreamId,
      accountId: args.accountId,
      repo: args.repo,
      refreshToken: account.refresh_token,
      failedAccessToken: args.failedAccessToken,
      fallbackPlan: args.fallbackPlan ?? chatgptPlanObservation(account.accessToken) ?? undefined,
      resolveFetcher: args.resolveFetcher,
    });
    return await raceFlightWithSignal(flight, args.signal, args.detach);
  }

  throw new Error(`ChatGPT access token resolution exhausted retries for upstream ${args.upstreamId}`);
};

export const ensureChatGPTAccessToken = async (
  args: EnsureChatGPTAccessTokenArgs,
): Promise<ChatGPTAccessTokenEntry> => {
  const result = await resolveChatGPTAccessToken({
    upstreamId: args.upstreamId,
    accountId: args.accountId,
    repo: args.repo,
    resolveFetcher: async () => args.fetcher,
    ...(args.force === undefined ? {} : { force: args.force }),
    ...(args.failedAccessToken === undefined ? {} : { failedAccessToken: args.failedAccessToken }),
    ...(args.fallbackPlan === undefined ? {} : { fallbackPlan: args.fallbackPlan }),
    ...(args.signal === undefined ? {} : { signal: args.signal }),
    ...(args.detach === undefined ? {} : { detach: args.detach }),
  });
  if (!result.ok) {
    throw args.signal?.reason ?? new Error('ChatGPT access token refresh wait aborted');
  }
  return result.value;
};

const performOAuthRefreshAndPersist = async (
  upstreamId: string,
  accountId: string | null,
  repo: UpstreamsRepoSlim,
  usedRefreshToken: string,
  failedAccessToken: string | undefined,
  fallbackPlan: ChatGPTPlanObservation | undefined,
  resolveFetcher: () => Promise<Fetcher>,
  recoveryAllowed: boolean,
): Promise<ChatGPTAccessTokenEntry> => {
  const fetcher = await resolveFetcher();
  let tokens;
  try {
    tokens = await refreshChatGPTAccessToken(usedRefreshToken, fetcher);
  } catch (error) {
    if (error instanceof ChatGPTOAuthSessionTerminatedError) {
      if (error.code === 'invalid_grant' && recoveryAllowed) {
        const recovered = await recoverFromRefreshRace(
          upstreamId,
          accountId,
          repo,
          usedRefreshToken,
          failedAccessToken,
          fallbackPlan,
          resolveFetcher,
        );
        if (recovered !== null) return recovered;
      }
      await persistChatGPTTerminalState(repo, upstreamId, accountId, 'refresh_failed', error.upstreamMessage, {
        onMissing: 'throw',
      });
    }
    throw error;
  }

  let planType: string | undefined;
  try {
    planType = tokens.id_token === undefined ? undefined : parseChatGPTIdTokenPlanType(tokens.id_token);
  } catch (parseError) {
    // Upstream already invalidated the previous refresh_token; persist the
    // rotated refresh_token before surfacing malformed id_token metadata.
    await persistChatGPTRefreshTokenRotation(repo, upstreamId, accountId, tokens.refresh_token, {
      onMissing: 'throw',
    });
    throw new ChatGPTOAuthRequestError(
      parseError instanceof Error ? parseError.message : String(parseError),
      { cause: parseError },
    );
  }

  const refreshedAt = new Date().toISOString();
  const minted: ChatGPTAccessTokenEntry = {
    token: tokens.access_token,
    expiresAt: chatgptTokenExpiresAt(tokens.expires_in),
    refreshedAt,
    ...(planType === undefined ? {} : { planType, planObservedAt: refreshedAt }),
  };

  let effectiveEntry: ChatGPTAccessTokenEntry = minted;
  await repo.saveState(upstreamId, current => {
    const state = readChatGPTUpstreamState(current);
    const idx = findChatGPTAccountIndex(state, accountId);
    if (idx < 0) {
      throw new TypeError(`ChatGPT upstream ${upstreamId} state has no credential for account ${accountId}`);
    }
    const stored = state.accounts[idx]!;
    const currentReusable = stored.accessToken !== null
      && stored.accessToken.token !== failedAccessToken
      && isChatGPTAccessTokenUsable(stored.accessToken, true);
    const effectiveFallbackPlan = latestPlanObservation(
      chatgptPlanObservation(stored.accessToken),
      fallbackPlan ?? null,
      undefined,
    ) ?? undefined;
    effectiveEntry = mergeChatGPTAccessTokenEntry(
      minted,
      currentReusable ? stored.accessToken : null,
      effectiveFallbackPlan,
    );
    return replaceChatGPTAccount(state, idx, account => ({
      ...account,
      refresh_token: tokens.refresh_token,
      state_updated_at: refreshedAt,
      accessToken: effectiveEntry,
    }));
  });

  return effectiveEntry;
};

// `invalid_grant` can mean either a revoked refresh_token or a sibling isolate
// winning the rotation race. Mirrors sub2api `oauth_refresh_api.go:tryRecoverFromRefreshRace`
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/oauth_refresh_api.go#L173-L193
const recoverFromRefreshRace = async (
  upstreamId: string,
  accountId: string | null,
  repo: UpstreamsRepoSlim,
  usedRefreshToken: string,
  failedAccessToken: string | undefined,
  fallbackPlan: ChatGPTPlanObservation | undefined,
  resolveFetcher: () => Promise<Fetcher>,
): Promise<ChatGPTAccessTokenEntry | null> => {
  const reread = await repo.getById(upstreamId);
  if (!reread) return null;
  const rereadState = readChatGPTUpstreamState(reread.state);
  const rereadAccount = rereadState.accounts.find(a => a.chatgptAccountId === accountId);
  if (!rereadAccount) return null;
  if (rereadAccount.state !== 'active') return null;
  if (rereadAccount.refresh_token === null || rereadAccount.refresh_token === usedRefreshToken) return null;
  console.info(
    `ChatGPT refresh-race recovered for upstream ${upstreamId} account ${accountId}: sibling rotated, using their access token`,
  );
  if (
    rereadAccount.accessToken !== null
    && rereadAccount.accessToken.token !== failedAccessToken
    && isChatGPTAccessTokenUsable(rereadAccount.accessToken, true)
  ) {
    return rereadAccount.accessToken;
  }
  return await performOAuthRefreshAndPersist(
    upstreamId,
    accountId,
    repo,
    rereadAccount.refresh_token,
    failedAccessToken,
    fallbackPlan ?? chatgptPlanObservation(rereadAccount.accessToken) ?? undefined,
    resolveFetcher,
    false,
  );
};

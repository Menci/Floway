import { parseChatGPTIdTokenPlanType } from './auth/jwt.ts';
import { ChatGPTOAuthSessionTerminatedError, chatgptTokenExpiresAt, refreshChatGPTAccessToken } from './auth/oauth.ts';
import {
  findChatGPTAccountIndex,
  persistChatGPTRefreshTokenRotation,
  persistChatGPTTerminalState,
  readChatGPTUpstreamState,
  replaceChatGPTAccount,
  type ChatGPTAccessTokenEntry,
  type ChatGPTAccountCredential,
} from './state.ts';
import type { Fetcher } from '@floway-dev/http';
import { secret, type Secret } from '@floway-dev/pipeline';
import {
  resolveOAuthAccessToken,
  UpstreamGoneError,
  type OAuthAccountState,
  type OAuthDetach,
  type OAuthTokenResolution,
  type UpstreamStateRepo,
} from '@floway-dev/upstream';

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

interface PersistChatGPTAccessTokenOptions {
  repo: UpstreamStateRepo;
  upstreamId: string;
  accountId: string | null;
  entry: ChatGPTAccessTokenEntry;
  where: string;
  fallbackPlan?: ChatGPTPlanObservation | undefined;
}

// The whole change is expressed against the state the repo hands us, so a
// write that loses its race is simply replayed against the winner's document
// and both changes survive. Storage failures propagate so the request path
// surfaces them rather than silently running on a stale cached token.
const persistAccessToken = async (opts: PersistChatGPTAccessTokenOptions): Promise<ChatGPTAccessTokenEntry> => {
  // The mutator is replayed on a lost race, so the diagnostic is recorded and
  // emitted once afterwards rather than logged from inside it.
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
      effectiveEntry = mergeChatGPTAccessTokenEntry(opts.entry, state.accounts[idx].accessToken, opts.fallbackPlan);
      if (JSON.stringify(effectiveEntry) === JSON.stringify(state.accounts[idx].accessToken)) return current;
      return replaceChatGPTAccount(state, idx, account => ({ ...account, accessToken: effectiveEntry }));
    });
  } catch (err) {
    // A minted access token is bookkeeping the next request re-derives, so an
    // operator deleting the upstream mid-request is not worth failing that
    // request over. Every other storage failure still propagates.
    if (!(err instanceof UpstreamGoneError)) throw err;
    console.warn(`${opts.where}: ChatGPT upstream ${opts.upstreamId} disappeared mid-request`);
    return effectiveEntry;
  }
  if (accountMissing) {
    console.warn(`${opts.where}: ChatGPT account ${opts.accountId} not found in upstream ${opts.upstreamId}`);
  }
  return effectiveEntry;
};

export const invalidateChatGPTAccessToken = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
  expectedToken: string,
): Promise<ChatGPTAccessTokenEntry | null> => {
  let retained: ChatGPTAccessTokenEntry | null = null;
  await repo.saveState(upstreamId, current => {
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

export interface EnsureChatGPTAccessTokenOptions {
  readonly signal?: AbortSignal;
  readonly detach?: OAuthDetach;
  readonly timeoutMs?: number;
  // Optional pre-loaded account snapshot from the caller's single fresh DB
  // read. Consumed once on the initial resolution attempt so the hot path
  // issues only one `getById`; race recovery and recursive retries still read
  // fresh state from storage.
  readonly initialAccount?: ChatGPTAccountCredential;
}

export interface ChatGPTAccessTokenLease {
  readonly entry: ChatGPTAccessTokenEntry;
  readonly freshlyMinted: boolean;
  readonly authorizationHeader: Secret<string>;
  // Compare-and-clears `entry.token` on 401 retry. Returns a sibling's winning
  // token ONLY when it passes the renewable usability gate; otherwise returns
  // `null` so the caller force-mints a fresh token.
  readonly invalidateAndCheckSibling: () => Promise<ChatGPTAccessTokenEntry | null>;
}

const toOAuthAccountState = (
  account: ChatGPTAccountCredential,
): OAuthAccountState<ChatGPTAccessTokenEntry, ChatGPTAccountCredential> => {
  const renewable = account.refresh_token !== null;
  return {
    account,
    active: account.state === 'active',
    refreshToken: account.refresh_token,
    accessToken: account.accessToken,
    accessTokenUsable: account.accessToken !== null && isChatGPTAccessTokenUsable(account.accessToken, renewable),
  };
};

// Reads, mints, and persists via the shared OAuth single-flight loop.
// Single-flight publication into the in-isolate registry is gated on `detach`
// (`waitUntil`) so a short-lived request context without a background anchor
// never publishes a flight that sibling callers could join. Cross-isolate
// siblings still race and recover via `invalid_grant` state re-read.
// Mirrors sub2api `oauth_refresh_api.go:tryRecoverFromRefreshRace` (lines
// 173-193). All other terminal codes (`app_session_terminated`,
// `invalid_refresh_token`, `invalid_client`, `unauthorized_client`,
// `access_denied`) signal credential death under any race scenario and skip
// recovery.
const resolveChatGPTAccessToken = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
  mint: (refreshToken: string, signal: AbortSignal) => Promise<ChatGPTAccessTokenEntry>,
  force = false,
  options: EnsureChatGPTAccessTokenOptions = {},
): Promise<OAuthTokenResolution<ChatGPTAccessTokenEntry>> => {
  // `null` is a legitimate account id, so JSON serialization keeps it distinct
  // from the literal string "null".
  const key = JSON.stringify(['chatgpt', upstreamId, accountId]);
  let preloadedAccount = options.initialAccount;

  return await resolveOAuthAccessToken<ChatGPTAccessTokenEntry, ChatGPTAccessTokenEntry, ChatGPTAccountCredential>({
    key,
    force,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.detach === undefined ? {} : { detach: options.detach }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    loadAccount: async () => {
      if (preloadedAccount !== undefined) {
        const account = preloadedAccount;
        preloadedAccount = undefined;
        return toOAuthAccountState(account);
      }
      const fresh = await repo.getById(upstreamId);
      if (!fresh) throw new Error(`ChatGPT upstream ${upstreamId} not found`);
      const account = readChatGPTUpstreamState(fresh.state).accounts.find(a => a.chatgptAccountId === accountId);
      if (!account) throw new Error(`ChatGPT account ${accountId} not found in upstream ${upstreamId}`);
      return toOAuthAccountState(account);
    },
    loadForRecovery: async () => {
      const reread = await repo.getById(upstreamId);
      if (!reread) return null;
      const rereadAccount = readChatGPTUpstreamState(reread.state).accounts.find(a => a.chatgptAccountId === accountId);
      if (!rereadAccount) return null;
      return toOAuthAccountState(rereadAccount);
    },
    onUnrefreshable: (state, isForced) => {
      // Nothing left to try for an access-only credential: the bearer in hand
      // is all there is, and it is either expired or absent. Say which, because
      // the operator's fix is the same but the reason changes what they check.
      if (isForced) {
        throw new ChatGPTAccessOnlyCredentialError('ChatGPT access-only credentials cannot be refreshed; re-import the credential');
      }
      if (state.accessToken !== null && state.accessToken.expiresAt !== null && state.accessToken.expiresAt <= Date.now()) {
        throw new ChatGPTAccessOnlyCredentialError('ChatGPT access token has expired and cannot be refreshed; re-import the credential');
      }
      throw new ChatGPTAccessOnlyCredentialError('ChatGPT access-only credential has no usable access token; re-import the credential');
    },
    mint: async (refreshToken, _state, flightSignal) => await mint(refreshToken, flightSignal),
    persist: async (minted, state) =>
      await persistAccessToken({
        repo,
        upstreamId,
        accountId,
        entry: minted,
        where: 'ensureChatGPTAccessToken',
        fallbackPlan: chatgptPlanObservation(state.account.accessToken) ?? undefined,
      }),
    isRefreshRaceError: error =>
      error instanceof ChatGPTOAuthSessionTerminatedError && error.code === 'invalid_grant',
    onRefreshRaceRecovered: () => {
      console.info(
        `ChatGPT refresh-race recovered for upstream ${upstreamId} account ${accountId}: sibling rotated, using their access token`,
      );
    },
  });
};

export const acquireChatGPTAccessTokenLease = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
  mint: (refreshToken: string, signal: AbortSignal) => Promise<ChatGPTAccessTokenEntry>,
  force = false,
  options: EnsureChatGPTAccessTokenOptions = {},
): Promise<ChatGPTAccessTokenLease> => {
  const resolution = await resolveChatGPTAccessToken(repo, upstreamId, accountId, mint, force, options);
  return {
    entry: resolution.entry,
    freshlyMinted: resolution.freshlyMinted,
    authorizationHeader: secret(`Bearer ${resolution.entry.token}`),
    invalidateAndCheckSibling: async () => {
      const retained = await invalidateChatGPTAccessToken(repo, upstreamId, accountId, resolution.entry.token);
      if (retained !== null && isChatGPTAccessTokenUsable(retained, true)) {
        return retained;
      }
      return null;
    },
  };
};

export const ensureChatGPTAccessToken = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
  mint: (refreshToken: string, signal: AbortSignal) => Promise<ChatGPTAccessTokenEntry>,
  // When true, skip the "cached access_token is still fresh" fast-path and
  // always mint a fresh one. Dashboard's Refresh button sets this so the
  // operator sees the row's tokens actually rotate; the data plane leaves
  // it false so a live request served from cache stays cheap.
  force = false,
  options: EnsureChatGPTAccessTokenOptions = {},
): Promise<ChatGPTAccessTokenEntry> =>
  (await resolveChatGPTAccessToken(repo, upstreamId, accountId, mint, force, options)).entry;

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

// Resolves a fresh bearer for background catalog/usage tasks, rotating refresh
// tokens strictly and flipping the stored account to `refresh_failed` before
// rethrowing when the upstream reports terminal session death.
export const ensureChatGPTBackgroundAccessToken = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
  fetcher: Fetcher,
): Promise<ChatGPTAccessTokenEntry> => {
  try {
    return await ensureChatGPTAccessToken(
      repo,
      upstreamId,
      accountId,
      (refreshToken, signal) => mintChatGPTAccessToken(
        refreshToken,
        fetcher,
        newRefreshToken => persistChatGPTRefreshTokenRotation(repo, upstreamId, accountId, newRefreshToken, { onMissing: 'throw' }),
        signal,
      ),
    );
  } catch (error) {
    if (error instanceof ChatGPTOAuthSessionTerminatedError) {
      await persistChatGPTTerminalState(repo, upstreamId, accountId, 'refresh_failed', error.upstreamMessage, { onMissing: 'throw' });
    }
    throw error;
  }
};

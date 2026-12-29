import { assertChatGPTUpstreamRecord } from './config.ts';
import { findChatGPTAccountIndex, readChatGPTUpstreamState, replaceChatGPTAccount, type ChatGPTQuotaSnapshot, type ChatGPTQuotaSnapshotMap } from './state.ts';
import { recordUpstreamMetrics, upstreamMetricIdentityKey, type UpstreamMetricIdentity, type UpstreamRecord, type UpstreamRuntimeRepo, type UpstreamStateRepo } from '@floway-dev/upstream';
import { chatgptMetrics, chatgptQuotaWindows, isObject, isUnsafeObjectKey } from '@floway-dev/upstream-chatgpt-shared';

export const CHATGPT_QUOTA_UNKNOWN_ACTIVE_LIMIT = 'unknown';

export const chatgptQuotaActiveLimitKey = (snapshot: ChatGPTQuotaSnapshot): string => {
  const key = snapshot.active_limit?.trim();
  return key && !isUnsafeObjectKey(key) ? key : CHATGPT_QUOTA_UNKNOWN_ACTIVE_LIMIT;
};

// Each window has independent usage and optional reset metadata.
// https://github.com/openai/codex/blob/602d2add6e6df7e2c301c0507434b02a7463337d/codex-rs/codex-api/src/rate_limits.rs
// This is the latest KNOWN timed quota restriction, not a recovery guarantee:
// an exhausted window without a reset remains in the snapshot but cannot date it.
const chatgptQuotaRestrictionUntil = (snapshot: ChatGPTQuotaSnapshot): string | undefined => {
  const horizons = [
    [snapshot.primary_used_percent, snapshot.primary_reset_after_at],
    [snapshot.secondary_used_percent, snapshot.secondary_reset_after_at],
  ] as const;
  const resets = horizons.flatMap(([used, reset]) => {
    if (used === undefined || !Number.isFinite(used) || used < 100 || reset === undefined) return [];
    const instant = Date.parse(reset);
    return Number.isFinite(instant) && instant > 0 ? [instant] : [];
  });
  return resets.length > 0 ? new Date(Math.max(...resets)).toISOString() : undefined;
};

const projectChatGPTQuota = (snapshot: ChatGPTQuotaSnapshot): ChatGPTQuotaSnapshot => {
  if (snapshot.ratelimited_until === undefined) return snapshot;
  const { ratelimited_until: _legacyUntil, ...reading } = snapshot;
  const until = chatgptQuotaRestrictionUntil(reading);
  return until === undefined ? reading : { ...reading, ratelimited_until: until };
};

export const readChatGPTMetricResetAt = (record: UpstreamRecord, metric: UpstreamMetricIdentity): string | null => {
  assertChatGPTUpstreamRecord(record);
  const accountId = record.config.accounts[0].chatgptAccountId;
  const snapshot = readChatGPTUpstreamState(record.state).accounts.find(account => account.chatgptAccountId === accountId)?.quotaSnapshot;
  if (snapshot == null) return null;
  const key = upstreamMetricIdentityKey(metric);
  for (const { data } of Object.values(snapshot).sort((a, b) => b.fetchedAt - a.fetchedAt)) {
    const window = chatgptQuotaWindows(data).find(({ identity }) => upstreamMetricIdentityKey(identity) === key);
    if (window !== undefined) return window.resetAt ?? null;
  }
  return null;
};

interface ParseChatGPTQuotaOptions {
  now: Date;
  isRateLimited: boolean;
}

export const parseChatGPTQuotaHeaders = (headers: Headers, options: ParseChatGPTQuotaOptions): ChatGPTQuotaSnapshot => {
  const snapshot: ChatGPTQuotaSnapshot = { observed_at: options.now.toISOString() };

  const readString = (header: string): string | undefined => {
    const v = headers.get(header);
    if (v === null) return undefined;
    const trimmed = v.trim();
    return trimmed === '' ? undefined : trimmed;
  };
  const readNumber = (header: string): number | undefined => {
    const v = headers.get(header);
    if (v === null) return undefined;
    // Blank rather than absent is how this backend reports a field that does
    // not apply -- a plan with no secondary window, an account with no credit
    // balance -- and `Number('')` is 0, which would render as a confident zero.
    if (v.trim() === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const readBool = (header: string): boolean | undefined => {
    const v = headers.get(header);
    if (v === null) return undefined;
    const lower = v.toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
    return undefined;
  };
  // Upstream renamed this reading on 2025-10-17: `-reset-at` states the instant
  // outright, where `-reset-after-seconds` states the offset from receipt. Both
  // are still sent, and a capture from 2025-09 carries only the offset, so the
  // rename added a header rather than replacing one. The instant is preferred
  // and the offset is the fallback, which is the shape the third-party clients
  // that read both settled on -- and which keeps this working on the day the
  // offset stops being sent.
  // https://github.com/openai/codex/commit/0e08dd605
  //
  // Zero and blank both mean "this plan has no such window" rather than "it
  // resets now": a capture pairs a blank `-reset-at` with a zero
  // `-reset-after-seconds` on a plan whose secondary window is 0 minutes wide.
  const resetInstant = (prefix: string): string | undefined => {
    const at = headers.get(`${prefix}-reset-at`)?.trim();
    if (at !== undefined && at !== '') {
      const epochSeconds = Number(at);
      // Epoch seconds today; RFC 3339 in builds from the three days after the
      // header landed, which is why clients that read it accept both.
      const instant = Number.isFinite(epochSeconds) ? epochSeconds * 1000 : Date.parse(at);
      if (Number.isFinite(instant) && instant > 0) return new Date(instant).toISOString();
    }
    const after = headers.get(`${prefix}-reset-after-seconds`)?.trim();
    if (after === undefined || after === '') return undefined;
    const seconds = Number(after);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return new Date(options.now.getTime() + seconds * 1000).toISOString();
  };

  const activeLimit = readString('x-codex-active-limit');
  if (activeLimit !== undefined) snapshot.active_limit = activeLimit;
  const planType = readString('x-codex-plan-type');
  if (planType !== undefined) snapshot.plan_type = planType;
  const primaryUsedPercent = readNumber('x-codex-primary-used-percent');
  if (primaryUsedPercent !== undefined) snapshot.primary_used_percent = primaryUsedPercent;
  const primaryWindowMinutes = readNumber('x-codex-primary-window-minutes');
  if (primaryWindowMinutes !== undefined) snapshot.primary_window_minutes = primaryWindowMinutes;
  const primaryResetAfterAt = resetInstant('x-codex-primary');
  if (primaryResetAfterAt !== undefined) snapshot.primary_reset_after_at = primaryResetAfterAt;
  const secondaryUsedPercent = readNumber('x-codex-secondary-used-percent');
  if (secondaryUsedPercent !== undefined) snapshot.secondary_used_percent = secondaryUsedPercent;
  const secondaryWindowMinutes = readNumber('x-codex-secondary-window-minutes');
  if (secondaryWindowMinutes !== undefined) snapshot.secondary_window_minutes = secondaryWindowMinutes;
  const secondaryResetAfterAt = resetInstant('x-codex-secondary');
  if (secondaryResetAfterAt !== undefined) snapshot.secondary_reset_after_at = secondaryResetAfterAt;
  const creditsHasCredits = readBool('x-codex-credits-has-credits');
  if (creditsHasCredits !== undefined) snapshot.credits_has_credits = creditsHasCredits;
  const creditsBalance = readNumber('x-codex-credits-balance');
  if (creditsBalance !== undefined) snapshot.credits_balance = creditsBalance;

  if (options.isRateLimited) {
    const until = chatgptQuotaRestrictionUntil(snapshot);
    if (until !== undefined) snapshot.ratelimited_until = until;
  }

  return snapshot;
};

const resetAtFromUnixSeconds = (value: unknown): string | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return new Date(value * 1000).toISOString();
};

// Parses WebSocket `codex.rate_limits` control events emitted on reused
// connections where HTTP response headers are absent after the 101 handshake.
// https://github.com/openai/codex/blob/bdf9511ddee7a8c9eeaa70f4510b1773ad9f33bd/codex-rs/codex-api/src/rate_limits.rs#L104-L178
export const parseChatGPTQuotaEvent = (
  event: Record<string, unknown>,
  now: Date,
): ChatGPTQuotaSnapshot | null => {
  if (event.type !== 'codex.rate_limits') return null;
  const snapshot: ChatGPTQuotaSnapshot = { observed_at: now.toISOString() };

  const rawLimit = typeof event.metered_limit_name === 'string' && event.metered_limit_name.trim() !== ''
    ? event.metered_limit_name
    : typeof event.limit_name === 'string' && event.limit_name.trim() !== ''
      ? event.limit_name
      : undefined;
  if (rawLimit !== undefined) {
    snapshot.active_limit = rawLimit.trim().toLowerCase().replaceAll('-', '_');
  }
  if (typeof event.plan_type === 'string' && event.plan_type.trim() !== '') {
    snapshot.plan_type = event.plan_type.trim();
  }

  if (isObject(event.rate_limits)) {
    for (const key of ['primary', 'secondary'] as const) {
      const window = event.rate_limits[key];
      if (!isObject(window) || typeof window.used_percent !== 'number' || !Number.isFinite(window.used_percent)) {
        continue;
      }
      snapshot[`${key}_used_percent`] = window.used_percent;
      if (typeof window.window_minutes === 'number' && Number.isFinite(window.window_minutes)) {
        snapshot[`${key}_window_minutes`] = window.window_minutes;
      }
      const resetAt = resetAtFromUnixSeconds(window.reset_at);
      if (resetAt !== undefined) snapshot[`${key}_reset_after_at`] = resetAt;
    }
  }

  if (isObject(event.credits)) {
    if (typeof event.credits.has_credits === 'boolean') {
      snapshot.credits_has_credits = event.credits.has_credits;
    }
    if (typeof event.credits.balance === 'string' && event.credits.balance.trim() !== '') {
      const balance = Number(event.credits.balance);
      if (Number.isFinite(balance)) snapshot.credits_balance = balance;
    } else if (typeof event.credits.balance === 'number' && Number.isFinite(event.credits.balance)) {
      snapshot.credits_balance = event.credits.balance;
    }
  }

  return hasChatGPTQuotaReading(snapshot) ? snapshot : null;
};

export const hasChatGPTQuotaReading = (snapshot: ChatGPTQuotaSnapshot): boolean => {
  const { observed_at: _observationTime, ...reading } = snapshot;
  return Object.keys(reading).length > 0;
};

// Every quota snapshot this account has observed, keyed by active limit.
//
// No TTL, which is the rule the other three providers state at their own slots:
// a reading rendered with the instant it was taken tells an operator more than
// an empty card does, and any traffic on the upstream replaces it. Only the
// dashboard reads this -- the data plane routes without consulting it -- so
// withholding a reading buys nothing and costs the page the only answer it has.
export const getChatGPTQuota = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
): Promise<ChatGPTQuotaSnapshotMap | null> => {
  const fresh = await repo.getById(upstreamId);
  if (!fresh) return null;
  const state = readChatGPTUpstreamState(fresh.state);
  const account = state.accounts.find(a => a.chatgptAccountId === accountId);
  const snapshots = account?.quotaSnapshot;
  if (!snapshots || Object.keys(snapshots).length === 0) return null;
  return Object.fromEntries(Object.entries(snapshots).map(([key, entry]) => [key, projectChatGPTQuota(entry.data)]));
};

export const putChatGPTQuota = async (
  repo: UpstreamRuntimeRepo,
  upstreamId: string,
  accountId: string | null,
  snapshot: ChatGPTQuotaSnapshot,
): Promise<void> => {
  const fetchedAt = Date.parse(snapshot.observed_at);
  await repo.upstreams.saveState(upstreamId, current => {
    const state = readChatGPTUpstreamState(current);
    const idx = findChatGPTAccountIndex(state, accountId);
    if (idx < 0) throw new Error(`putChatGPTQuota: ChatGPT account ${accountId} not found in upstream ${upstreamId}`);
    return replaceChatGPTAccount(state, idx, account => ({
      ...account,
      quotaSnapshot: { ...account.quotaSnapshot ?? {}, [chatgptQuotaActiveLimitKey(snapshot)]: { fetchedAt, data: snapshot } },
    }));
  });
  await recordUpstreamMetrics(repo, upstreamId, chatgptMetrics(snapshot), fetchedAt);
};

// A successful earned reset invalidates every locally observed window. Do not
// synthesize zeroes: OpenAI explicitly requires clients to refetch limits after
// redemption, and the next ChatGPT response will repopulate the same slot.
// https://github.com/openai/codex/blob/ac7634b9f73ec1bf96466be7a5869f0949d20b30/codex-rs/app-server/README.md#8-earned-rate-limit-resets-chatgpt
export const clearChatGPTQuota = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
): Promise<void> => {
  await repo.saveState(upstreamId, current => {
    const state = readChatGPTUpstreamState(current);
    const idx = findChatGPTAccountIndex(state, accountId);
    if (idx < 0) throw new Error(`clearChatGPTQuota: ChatGPT account ${accountId} not found in upstream ${upstreamId}`);
    if (state.accounts[idx].quotaSnapshot === null) return current;
    return replaceChatGPTAccount(state, idx, account => ({ ...account, quotaSnapshot: null }));
  });
};

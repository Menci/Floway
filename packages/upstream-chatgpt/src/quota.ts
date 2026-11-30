import { isUnsafeObjectKey } from './auth/guards.ts';
import { findChatGPTAccountIndex, readChatGPTUpstreamState, replaceChatGPTAccount, type ChatGPTQuotaSnapshot, type ChatGPTQuotaSnapshotMap } from './state.ts';
import { chatgptMetrics } from './upstream-metrics.ts';
import { getUpstreamRuntimeRepo, normalizeUpstreamMetricIdentity, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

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

interface ParseChatGPTQuotaOptions {
  now: Date;
  isRateLimited: boolean;
}

const readHeaderString = (headers: Headers, header: string): string | undefined => {
  const v = headers.get(header);
  if (v === null) return undefined;
  const trimmed = v.trim();
  return trimmed === '' ? undefined : trimmed;
};

const readHeaderNumber = (headers: Headers, header: string): number | undefined => {
  const v = headers.get(header);
  if (v === null) return undefined;
  // Blank rather than absent is how this backend reports a field that does
  // not apply -- a plan with no secondary window, an account with no credit
  // balance -- and `Number('')` is 0, which would render as a confident zero.
  if (v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

const readHeaderBool = (headers: Headers, header: string): boolean | undefined => {
  const v = headers.get(header);
  if (v === null) return undefined;
  const lower = v.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  return undefined;
};

export const parseChatGPTQuotaHeaders = (headers: Headers, options: ParseChatGPTQuotaOptions): ChatGPTQuotaSnapshot => {
  const snapshot: ChatGPTQuotaSnapshot = { observed_at: options.now.toISOString() };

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

  const activeLimit = readHeaderString(headers, 'x-codex-active-limit');
  if (activeLimit !== undefined) snapshot.active_limit = activeLimit;
  const planType = readHeaderString(headers, 'x-codex-plan-type');
  if (planType !== undefined) snapshot.plan_type = planType;
  const primaryUsed = readHeaderNumber(headers, 'x-codex-primary-used-percent');
  if (primaryUsed !== undefined) snapshot.primary_used_percent = primaryUsed;
  const primaryWindow = readHeaderNumber(headers, 'x-codex-primary-window-minutes');
  if (primaryWindow !== undefined) snapshot.primary_window_minutes = primaryWindow;
  const primaryReset = resetInstant('x-codex-primary');
  if (primaryReset !== undefined) snapshot.primary_reset_after_at = primaryReset;
  const secondaryUsed = readHeaderNumber(headers, 'x-codex-secondary-used-percent');
  if (secondaryUsed !== undefined) snapshot.secondary_used_percent = secondaryUsed;
  const secondaryWindow = readHeaderNumber(headers, 'x-codex-secondary-window-minutes');
  if (secondaryWindow !== undefined) snapshot.secondary_window_minutes = secondaryWindow;
  const secondaryReset = resetInstant('x-codex-secondary');
  if (secondaryReset !== undefined) snapshot.secondary_reset_after_at = secondaryReset;
  const hasCredits = readHeaderBool(headers, 'x-codex-credits-has-credits');
  if (hasCredits !== undefined) snapshot.credits_has_credits = hasCredits;
  const creditsBalance = readHeaderNumber(headers, 'x-codex-credits-balance');
  if (creditsBalance !== undefined) snapshot.credits_balance = creditsBalance;

  if (options.isRateLimited) {
    const until = chatgptQuotaRestrictionUntil(snapshot);
    if (until !== undefined) snapshot.ratelimited_until = until;
  }

  return snapshot;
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
  upstreamId: string,
  accountId: string | null,
  resolveRepo: () => UpstreamRuntimeRepo = getUpstreamRuntimeRepo,
): Promise<ChatGPTQuotaSnapshotMap | null> => {
  const fresh = await resolveRepo().upstreams.getById(upstreamId);
  if (!fresh) return null;
  const state = readChatGPTUpstreamState(fresh.state);
  const account = state.accounts.find(a => a.chatgptAccountId === accountId);
  const snapshots = account?.quotaSnapshot;
  if (!snapshots || Object.keys(snapshots).length === 0) return null;
  return Object.fromEntries(Object.entries(snapshots).map(([key, entry]) => [key, projectChatGPTQuota(entry.data)]));
};

export const putChatGPTQuota = async (
  upstreamId: string,
  accountId: string | null,
  snapshot: ChatGPTQuotaSnapshot,
  resolveRepo: () => UpstreamRuntimeRepo = getUpstreamRuntimeRepo,
): Promise<void> => {
  const fetchedAt = Date.parse(snapshot.observed_at);
  const repo = resolveRepo();
  await repo.upstreams.saveState(upstreamId, current => {
    const state = readChatGPTUpstreamState(current);
    const idx = findChatGPTAccountIndex(state, accountId);
    if (idx < 0) throw new Error(`putChatGPTQuota: ChatGPT account ${accountId} not found in upstream ${upstreamId}`);
    return replaceChatGPTAccount(state, idx, account => ({
      ...account,
      quotaSnapshot: { ...account.quotaSnapshot ?? {}, [chatgptQuotaActiveLimitKey(snapshot)]: { fetchedAt, data: snapshot } },
    }));
  });
  await Promise.all(chatgptMetrics(snapshot).map(metric => {
    const identity = normalizeUpstreamMetricIdentity(metric.name, metric.labels);
    return repo.recordUpstreamMetric(upstreamId, identity.name, identity.labels, metric.value, fetchedAt);
  }));
};

// A successful earned reset invalidates every locally observed window. Do not
// synthesize zeroes: OpenAI explicitly requires clients to refetch limits after
// redemption, and the next ChatGPT response will repopulate the same slot.
// https://github.com/openai/codex/blob/ac7634b9f73ec1bf96466be7a5869f0949d20b30/codex-rs/app-server/README.md#8-earned-rate-limit-resets-chatgpt
export const clearChatGPTQuota = async (
  upstreamId: string,
  accountId: string | null,
  resolveRepo: () => UpstreamRuntimeRepo = getUpstreamRuntimeRepo,
): Promise<void> => {
  await resolveRepo().upstreams.saveState(upstreamId, current => {
    const state = readChatGPTUpstreamState(current);
    const idx = findChatGPTAccountIndex(state, accountId);
    if (idx < 0) throw new Error(`clearChatGPTQuota: ChatGPT account ${accountId} not found in upstream ${upstreamId}`);
    if (state.accounts[idx].quotaSnapshot === null) return current;
    return replaceChatGPTAccount(state, idx, account => ({ ...account, quotaSnapshot: null }));
  });
};

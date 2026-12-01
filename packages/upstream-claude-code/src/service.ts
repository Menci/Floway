import {
  createClaudeCodeInFlightEnsures,
  ensureClaudeCodeAccessTokenInternal,
  invalidateClaudeCodeAccessToken,
  type ClaudeCodeInFlightEnsures,
} from './access-token.ts';
import { ClaudeCodeOAuthRefreshError, ClaudeCodeOAuthSessionTerminatedError } from './auth/oauth.ts';
import { claudeCodeRateLimitedUntil, type ClaudeCodeQuotaSnapshot } from './quota.ts';
import { readClaudeCodeUpstreamState, replaceSoleAccount, type ClaudeCodeAccountCredential } from './state.ts';
import { claudeCodeQuotaMetrics } from './upstream-metrics.ts';
import type { Fetcher } from '@floway-dev/http';
import { secret, type Secret, type WorkerScope } from '@floway-dev/pipeline';
import {
  getUpstreamRuntimeRepo,
  normalizeUpstreamMetricIdentity,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

export type ClaudeCodeAuthorization =
  | { kind: 'authorized'; header: Secret<string>; freshlyMinted: boolean }
  | { kind: 'unavailable'; message: string }
  | { kind: 'refresh-failed'; error: ClaudeCodeOAuthRefreshError }
  | { kind: 'aborted'; cause: unknown };

export type ClaudeCodeAuthorizationDecision = ClaudeCodeAuthorization
  | { kind: 'rate-limited'; reset: string; retryAfterSeconds: number };

export interface ClaudeCodeService {
  authorize(
    upstreamId: string,
    modelId: string,
    getFetcher: () => Promise<Fetcher>,
    signal: AbortSignal,
    log: WorkerScope['log'],
    onOrphanedPersistence: (persistence: Promise<void>) => void,
  ): Promise<ClaudeCodeAuthorizationDecision>;
  refreshAfterUnauthorized(
    upstreamId: string,
    getFetcher: () => Promise<Fetcher>,
    signal: AbortSignal,
    log: WorkerScope['log'],
    onOrphanedPersistence: (persistence: Promise<void>) => void,
  ): Promise<ClaudeCodeAuthorization>;
  persistQuota(
    upstreamId: string,
    modelId: string,
    snapshot: ClaudeCodeQuotaSnapshot,
    fetchedAt: number,
    log: WorkerScope['log'],
  ): Promise<void>;
  persistSentinel(
    upstreamId: string,
    message: string,
    status: 400 | 403,
    log: WorkerScope['log'],
  ): Promise<void>;
}

export const createClaudeCodeService = (
  resolveRepo: () => UpstreamRuntimeRepo = getUpstreamRuntimeRepo,
  inFlight: ClaudeCodeInFlightEnsures = createClaudeCodeInFlightEnsures(),
): ClaudeCodeService => {
  const ensure = async (
    upstreamId: string,
    repo: UpstreamRuntimeRepo,
    getFetcher: () => Promise<Fetcher>,
    signal: AbortSignal,
    log: WorkerScope['log'],
    onOrphanedPersistence: (persistence: Promise<void>) => void,
  ): Promise<ClaudeCodeAuthorization> => {
    if (signal.aborted) return { kind: 'aborted', cause: signal.reason };
    const fetcher = await getFetcher();
    if (signal.aborted) return { kind: 'aborted', cause: signal.reason };
    try {
      const { entry, freshlyMinted } = await ensureClaudeCodeAccessTokenInternal({
        upstreamId,
        repo: repo.upstreams,
        fetcher,
        signal,
        log,
        inFlight,
        onOrphanedPersistence,
      });
      return { kind: 'authorized', header: secret(entry.token).map(token => `Bearer ${token}`), freshlyMinted };
    } catch (error) {
      if (error instanceof ClaudeCodeOAuthSessionTerminatedError) {
        return { kind: 'unavailable', message: `Claude Code refresh failed: ${error.upstreamMessage}` };
      }
      if (error instanceof ClaudeCodeOAuthRefreshError) {
        if (error.kind === 'abort') return { kind: 'aborted', cause: error.cause };
        return { kind: 'refresh-failed', error };
      }
      throw error;
    }
  };

  return {
    async authorize(upstreamId, modelId, getFetcher, signal, log, onOrphanedPersistence) {
      if (signal.aborted) return { kind: 'aborted', cause: signal.reason };
      const repo = resolveRepo();
      const record = await repo.upstreams.getById(upstreamId);
      if (record === null) throw new Error(`Claude Code upstream ${upstreamId} disappeared mid-request`);
      const account = readClaudeCodeUpstreamState(record.state).accounts[0];
      if (account.state !== 'active') {
        return { kind: 'unavailable', message: `Claude Code account is ${account.state}: ${account.stateMessage}` };
      }

      const now = Date.now();
      const reset = claudeCodeRateLimitedUntil(account.quotaSnapshot, now, modelId);
      if (reset !== null) {
        return { kind: 'rate-limited', reset, retryAfterSeconds: Math.max(0, Math.ceil((Date.parse(reset) - now) / 1000)) };
      }
      return await ensure(upstreamId, repo, getFetcher, signal, log, onOrphanedPersistence);
    },

    async refreshAfterUnauthorized(upstreamId, getFetcher, signal, log, onOrphanedPersistence) {
      if (signal.aborted) return { kind: 'aborted', cause: signal.reason };
      const repo = resolveRepo();
      await invalidateClaudeCodeAccessToken({ upstreamId, repo: repo.upstreams });
      return await ensure(upstreamId, repo, getFetcher, signal, log, onOrphanedPersistence);
    },

    async persistQuota(upstreamId, modelId, snapshot, fetchedAt, log) {
      const repo = resolveRepo();
      let previousAccount!: ClaudeCodeAccountCredential;
      await repo.upstreams.saveState(upstreamId, current => {
        const state = readClaudeCodeUpstreamState(current);
        previousAccount = state.accounts[0];
        if (previousAccount.quotaSnapshot !== null && previousAccount.quotaSnapshot.fetchedAt > fetchedAt) return state;
        return replaceSoleAccount(state, account => ({
          ...account,
          quotaSnapshot: { fetchedAt, modelId, data: snapshot },
        }));
      });
      await Promise.all(claudeCodeQuotaMetrics(snapshot).map(({ name, labels, value }) => {
        const identity = normalizeUpstreamMetricIdentity(name, labels);
        return repo.recordUpstreamMetric(upstreamId, identity.name, identity.labels, value, fetchedAt);
      }));
      const prior = previousAccount.quotaSnapshot;
      const priorStatus = prior === null ? null : prior.data.status;
      if (priorStatus === snapshot.status || (prior !== null && prior.fetchedAt > fetchedAt)) return;
      log.withFields({
        upstream_id: upstreamId,
        account_uuid: previousAccount.accountUuid,
        from_status: priorStatus,
        to_status: snapshot.status,
        reset_at_iso: snapshot.reset,
        representative_claim: snapshot.representativeClaim,
        model: modelId,
      }).log('claude_code_quota_state_transition');
    },

    async persistSentinel(upstreamId, message, status, log) {
      const repo = resolveRepo();
      const flippedAt = new Date().toISOString();
      const reason = status === 400 ? 'org_disabled_400_sentinel' : 'org_banned_403_sentinel';
      log.withFields({
        upstream_id: upstreamId,
        upstream_status: status,
        reason,
      }).warn('claude_code_terminal_sentinel_detected');
      let previousAccount!: ClaudeCodeAccountCredential;
      await repo.upstreams.saveState(upstreamId, current => {
        const state = readClaudeCodeUpstreamState(current);
        previousAccount = state.accounts[0];
        if (previousAccount.state !== 'active') return state;
        return replaceSoleAccount(state, account => ({
          ...account,
          state: 'refresh_failed',
          stateMessage: message,
          stateUpdatedAt: flippedAt,
          accessToken: null,
        }));
      });
      if (previousAccount.state !== 'active') return;
      log.withFields({
        upstream_id: upstreamId,
        account_uuid: previousAccount.accountUuid,
        from_state: previousAccount.state,
        to_state: 'refresh_failed',
        upstream_status: status,
        reason,
        message,
      }).warn('claude_code_account_state_flip');
    },
  };
};

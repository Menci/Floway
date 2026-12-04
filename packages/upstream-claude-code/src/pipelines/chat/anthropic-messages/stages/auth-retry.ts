import {
  ensureClaudeCodeAccessToken,
  invalidateClaudeCodeAccessToken,
  type EnsuredAccessToken,
} from '../../../../access-token.ts';
import { ClaudeCodeOAuthSessionTerminatedError } from '../../../../auth/oauth.ts';
import type { ClaudeCodeUpstreamData } from '../../../../models.ts';
import { claudeCodeRateLimitedUntil } from '../../../../quota.ts';
import { readClaudeCodeUpstreamState } from '../../../../state.ts';
import {
  err,
  ok,
  required,
  secret,
  setHeader,
  type Result,
} from '@floway-dev/pipeline';
import {
  defineUpstreamOpFacts,
  isOAuthTokenRateLimitError,
  jsonProtocolError,
  OAuthRefreshTimeoutError,
  textProtocolError,
  type OAuthDetach,
  type ProtocolError,
} from '@floway-dev/upstream';

const space = defineUpstreamOpFacts<'anthropicMessages'>();

const claudeCodeSynthetic503 = (message: string): ProtocolError =>
  jsonProtocolError(
    503,
    { error: { type: 'claude_code_upstream_unavailable', message } },
    'upstream',
  );

const claudeCodeSynthetic429 = (message: string, retryAtIso: string | null, now: Date): ProtocolError => {
  const retryAfterSeconds = retryAtIso === null
    ? 60
    : Math.max(0, Math.ceil((new Date(retryAtIso).getTime() - now.getTime()) / 1000));
  return jsonProtocolError(
    429,
    { error: { type: 'claude_code_rate_limited', message, retry_at: retryAtIso } },
    'upstream',
    [['retry-after', String(retryAfterSeconds)]],
  );
};

// Consolidated pre-dial gate, OAuth token resolution, and 401 retry stage.
// Enforces account-health 503 and cached-quota 429 gates before refreshing
// credentials, wraps the OAuth bearer in `secret(...)`, publishes single-flight
// refreshes via `scope.detach`, preserves OAuth `/v1/oauth/token` 429 +
// `Retry-After` as failover-eligible `ProtocolError`s, and discards the prior
// 401 child call before retrying or returning in-place.
export const claudeCodeAuthAndRetryStage = space.defineStage({
  name: 'claude-code:anthropicMessages:auth-retry',
  through: {
    request: {
      needs: {
        'http.headers': required,
        upstream: required,
        model: required,
      },
      provides: {
        'http.headers': required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      provides: {
        http: required,
        outcome: required,
      },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const upstreamModelId = (facts.model.upstreamData as ClaudeCodeUpstreamData).upstreamModelId;
    const upstreamsRepo = scope.services.repo.upstreams;

    const fresh = await upstreamsRepo.getById(facts.upstream.id);
    if (!fresh) throw new Error(`Claude Code upstream ${facts.upstream.id} disappeared mid-request`);
    const state = readClaudeCodeUpstreamState(fresh.state);
    const account = state.accounts[0];

    const inPlaceError = (error: ProtocolError) => ({
      http: null,
      outcome: { kind: 'error' as const, error },
    });

    if (account.state !== 'active') {
      return inPlaceError(claudeCodeSynthetic503(
        `Claude Code account is ${account.state}: ${account.stateMessage}`,
      ));
    }

    // A cached quota deadline avoids refreshing credentials for a deferred request.
    const now = new Date();
    const resetIso = claudeCodeRateLimitedUntil(account.quotaSnapshot, now.getTime(), upstreamModelId);
    if (resetIso !== null) {
      return inPlaceError(claudeCodeSynthetic429(
        `Claude Code upstream rate-limited until ${resetIso}`,
        resetIso,
        now,
      ));
    }

    const fetcher = scope.services.fetcher(facts.upstream);
    const detach: OAuthDetach = worker => {
      scope.detach(async () => {
        await worker();
      });
    };

    const ensureToken = async (): Promise<Result<EnsuredAccessToken, ProtocolError>> => {
      try {
        const ensured = await ensureClaudeCodeAccessToken({
          upstreamId: facts.upstream.id,
          repo: upstreamsRepo,
          fetcher,
          signal: scope.signal,
          detach,
        });
        return ok(ensured);
      } catch (error) {
        if (isOAuthTokenRateLimitError(error)) {
          return err(error.toProtocolError());
        }
        if (error instanceof ClaudeCodeOAuthSessionTerminatedError) {
          // ensureClaudeCodeAccessToken already persisted the terminal state.
          return err(claudeCodeSynthetic503(`Claude Code refresh failed: ${error.upstreamMessage}`));
        }
        if (error instanceof OAuthRefreshTimeoutError) {
          return err(textProtocolError(502, error.message, 'upstream'));
        }
        if (scope.signal.aborted) {
          const message = scope.signal.reason instanceof Error
            ? scope.signal.reason.message
            : 'Upstream request aborted';
          return err(textProtocolError(502, message, 'upstream'));
        }
        throw error;
      }
    };

    const initial = await ensureToken();
    if (!initial.ok) {
      return inPlaceError(initial.error);
    }

    const firstCall = scope.next({
      ...facts,
      'http.headers': setHeader(
        facts['http.headers'],
        'authorization',
        secret(`Bearer ${initial.value.entry.token}`),
      ),
    });
    const firstRes = await firstCall;

    if (
      firstRes.outcome.kind === 'error'
      && firstRes.http?.status === 401
      && !initial.value.freshlyMinted
    ) {
      // Cached token rejected: discard the prior child call before invalidating
      // the cached entry and retrying once with a freshly minted token. A
      // second 401 surfaces verbatim so the operator sees the upstream message.
      scope.abort(firstCall).discard();
      await invalidateClaudeCodeAccessToken({
        upstreamId: facts.upstream.id,
        repo: upstreamsRepo,
      });

      const refreshed = await ensureToken();
      if (!refreshed.ok) {
        return inPlaceError(refreshed.error);
      }

      const retryCall = scope.next({
        ...facts,
        'http.headers': setHeader(
          facts['http.headers'],
          'authorization',
          secret(`Bearer ${refreshed.value.entry.token}`),
        ),
      });
      return await retryCall;
    }

    return firstRes;
  },
});

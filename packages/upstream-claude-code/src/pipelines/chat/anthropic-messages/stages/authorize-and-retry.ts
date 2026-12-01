import { resolveClaudeCodeAccessToken, type EnsuredAccessToken } from '../../../../access-token.ts';
import {
  ClaudeCodeOAuthSessionTerminatedError,
  isClaudeCodeOAuthRequestError,
} from '../../../../auth/oauth.ts';
import { claudeCodeRateLimitedUntil } from '../../../../quota.ts';
import { readClaudeCodeUpstreamState, type ClaudeCodeAccountCredential } from '../../../../state.ts';
import { resolveClaudeCodeUpstreamModelId } from '../lib/shaping.ts';
import { setHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { optional, required, secret, type ProducerScope } from '@floway-dev/pipeline';
import {
  upstreamOperationFacts,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const abortReasonMessage = (reason: unknown): string => {
  if (reason instanceof Error) return reason.message || reason.name;
  return String(reason);
};

const claudeCodeUnavailableError = (message: string, status = 503): ProtocolError => ({
  body: { error: { type: 'claude_code_upstream_unavailable', message } },
  source: 'local',
  status,
});

const claudeCodeRateLimitedError = (message: string, retryAtIso: string, now: Date): ProtocolError => {
  const retryAfterSeconds = Math.max(0, Math.ceil((new Date(retryAtIso).getTime() - now.getTime()) / 1000));
  return {
    body: { error: { type: 'claude_code_rate_limited', message, retry_at: retryAtIso } },
    source: 'local',
    status: 429,
    headers: [['retry-after', String(retryAfterSeconds)]],
  };
};

const localErrorAnswer = (error: ProtocolError) => ({
  http: null,
  outcome: { kind: 'error' as const, error },
});

const withUsageModelKey = <T extends { readonly outcome: UpstreamOutcome<'anthropicMessages'> }>(
  back: T,
  upstreamModelId: string,
  declaredUpstreamModelId: string,
): T & { readonly usageModelKey?: string } => (
  back.outcome.kind !== 'error' && upstreamModelId !== declaredUpstreamModelId
    ? { ...back, usageModelKey: upstreamModelId }
    : back
);

const acquireTokenOrLocalError = async (
  upstream: UpstreamSnapshot,
  scope: ProducerScope<UpstreamServices>,
  options: {
    readonly preloadedAccount?: ClaudeCodeAccountCredential;
    readonly failedAccessToken?: string;
  },
): Promise<{ readonly ok: true; readonly access: EnsuredAccessToken } | { readonly ok: false; readonly error: ProtocolError }> => {
  try {
    const resolved = await resolveClaudeCodeAccessToken({
      upstreamId: upstream.id,
      repo: scope.services.repo.upstreams,
      resolveFetcher: () => scope.services.fetcher(upstream, { purpose: 'auxiliary' }),
      ...(options.preloadedAccount === undefined ? {} : { preloadedAccount: options.preloadedAccount }),
      ...(options.failedAccessToken === undefined ? {} : { failedAccessToken: options.failedAccessToken }),
      signal: scope.signal,
      detach: scope.detach,
    });
    if (!resolved.ok) {
      return {
        ok: false,
        error: {
          body: abortReasonMessage(scope.signal.reason),
          source: 'local',
          status: 503,
        },
      };
    }
    return { ok: true, access: resolved.value };
  } catch (error) {
    if (error instanceof ClaudeCodeOAuthSessionTerminatedError) {
      return { ok: false, error: claudeCodeUnavailableError(`Claude Code refresh failed: ${error.upstreamMessage}`) };
    }
    if (isClaudeCodeOAuthRequestError(error)) {
      return { ok: false, error: claudeCodeUnavailableError(error instanceof Error ? error.message : String(error), 502) };
    }
    throw error;
  }
};

export const authorizeAndRetryStage = upstreamOperationFacts<'anthropicMessages'>().defineStage({
  name: 'claude-code:authorize-and-retry',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        usageModelKey: optional<string>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
  },
  execute: async (facts, scope) => {
    if (scope.signal.aborted) {
      return localErrorAnswer({
        body: abortReasonMessage(scope.signal.reason),
        source: 'local',
        status: 503,
      });
    }

    const upstreamModelId = resolveClaudeCodeUpstreamModelId(facts.model);
    const fresh = await scope.services.repo.upstreams.getById(facts.upstream.id);
    if (!fresh) {
      throw new Error(`Claude Code upstream ${facts.upstream.id} disappeared mid-request`);
    }
    const account = readClaudeCodeUpstreamState(fresh.state).accounts[0];

    if (account.state !== 'active') {
      return localErrorAnswer(claudeCodeUnavailableError(
        `Claude Code account is ${account.state}: ${account.stateMessage}`,
      ));
    }

    // A cached quota deadline avoids refreshing credentials for a deferred request.
    const now = new Date();
    const resetIso = claudeCodeRateLimitedUntil(account.quotaSnapshot, now.getTime(), upstreamModelId);
    if (resetIso !== null) {
      return localErrorAnswer(claudeCodeRateLimitedError(
        `Claude Code upstream rate-limited until ${resetIso}`,
        resetIso,
        now,
      ));
    }

    const initial = await acquireTokenOrLocalError(facts.upstream, scope, { preloadedAccount: account });
    if (!initial.ok) {
      return localErrorAnswer(initial.error);
    }

    const firstHeaders = setHeader(
      facts['http.headers'],
      'authorization',
      secret(`Bearer ${initial.access.entry.token}`),
    );
    const firstCall = scope.next({ ...facts, 'http.headers': firstHeaders });
    const firstBack = await firstCall;

    const isUpstream401 = firstBack.outcome.kind === 'error'
      && firstBack.outcome.error.source === 'upstream'
      && (firstBack.outcome.error.status ?? firstBack.http?.status) === 401;

    if (!isUpstream401 || initial.access.freshlyMinted || scope.signal.aborted) {
      return withUsageModelKey(firstBack, upstreamModelId, facts.model.upstreamModelId);
    }

    scope.abort(firstCall).discard();

    const refreshed = await acquireTokenOrLocalError(facts.upstream, scope, {
      failedAccessToken: initial.access.entry.token,
    });
    if (!refreshed.ok) {
      return localErrorAnswer(refreshed.error);
    }

    const retryHeaders = setHeader(
      facts['http.headers'],
      'authorization',
      secret(`Bearer ${refreshed.access.entry.token}`),
    );
    const retryBack = await scope.next({ ...facts, 'http.headers': retryHeaders });
    return withUsageModelKey(retryBack, upstreamModelId, facts.model.upstreamModelId);
  },
});

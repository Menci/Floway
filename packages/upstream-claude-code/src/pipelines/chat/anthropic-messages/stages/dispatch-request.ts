import {
  acquireClaudeCodeAccessTokenLease,
  type ClaudeCodeAccessTokenLease,
} from '../../../../access-token.ts';
import { ClaudeCodeOAuthSessionTerminatedError } from '../../../../auth/oauth.ts';
import {
  detectClaudeCodeTerminalSentinel,
  isClaudeCodeShapedRequest,
} from '../../../../detection.ts';
import { pickClaudeCodeHeaders } from '../../../../headers.ts';
import { logInfo, logWarn } from '../../../../log.ts';
import {
  claudeCodeRateLimitedUntil,
  parseClaudeCodeQuotaHeaders,
  type ClaudeCodeQuotaSnapshot,
} from '../../../../quota.ts';
import {
  readClaudeCodeUpstreamState,
  replaceSoleAccount,
  type ClaudeCodeAccountCredential,
} from '../../../../state.ts';
import { claudeCodeQuotaMetrics } from '../../../../upstream-metrics.ts';
import { applyClaudeCodeMimicry } from '../lib/mimicry.ts';
import { isAbortError, isFailoverTransportError } from '@floway-dev/http';
import {
  deleteHeader,
  err,
  filterHeaders,
  hasHeader,
  headersToPlainEntries,
  ok,
  optional,
  required,
  setHeader,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  abortedHttpTransportFailure,
  abortedOperationError,
  formatBufferedBodySnippet,
  isOAuthTokenRateLimitError,
  recordUpstreamMetrics,
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  upstreamOpSpaces,
  type OAuthDetach,
  type OperationError,
  type OperationErrorResponse,
  type UpstreamRuntimeRepo,
  type UpstreamStateRepo,
} from '@floway-dev/upstream';

export const ANTHROPIC_MESSAGES_ENDPOINT = 'https://api.anthropic.com/v1/messages?beta=true';

// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L421-L444
const ALLOWED_PASSTHROUGH_HEADER_NAMES: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'anthropic-dangerous-direct-browser-access',
  'anthropic-version',
  'content-type',
  'sec-fetch-mode',
  'user-agent',
  'x-app',
  'x-claude-code-session-id',
  'x-client-request-id',
]);

const ALLOWED_STAINLESS_HEADER_RE = /^x-stainless-(?:retry-count|timeout|lang|package-version|os|arch|runtime|runtime-version|helper-method)$/;

const isAllowedPassthroughHeader = (name: string): boolean => {
  const lower = name.toLowerCase();
  return ALLOWED_PASSTHROUGH_HEADER_NAMES.has(lower) || ALLOWED_STAINLESS_HEADER_RE.test(lower);
};

type ClaudeCodeShortCircuitOutcome = OperationErrorResponse<AnthropicErrorBody>;

const claudeCodeSynthetic503 = (message: string): ClaudeCodeShortCircuitOutcome => ({
  'outbound.http.head': ok({ status: 503, headers: [] }),
  response: err({
    kind: 'protocol',
    error: {
      type: 'error',
      error: { type: 'claude_code_upstream_unavailable', message },
    },
  }),
});

const claudeCodeSynthetic429 = (
  message: string,
  retryAtIso: string,
  now: Date,
): ClaudeCodeShortCircuitOutcome => {
  const retryAfterSeconds = Math.max(0, Math.ceil((new Date(retryAtIso).getTime() - now.getTime()) / 1000));
  return {
    'outbound.http.head': ok({ status: 429, headers: [['retry-after', String(retryAfterSeconds)]] }),
    response: err({
      kind: 'protocol',
      error: {
        type: 'error',
        error: { type: 'rate_limit_error', message },
      },
    }),
  };
};

const extractErrorBodyText = (error: OperationError<AnthropicErrorBody>): string | null => {
  if (error.kind === 'protocol') return JSON.stringify(error.error);
  if (error.kind === 'raw') {
    if (error.body.kind === 'json') return JSON.stringify(error.body.value);
    return formatBufferedBodySnippet(error.body);
  }
  return null;
};

const persistClaudeCodeQuotaSnapshot = async (
  repo: UpstreamRuntimeRepo,
  upstreamId: string,
  modelId: string,
  snapshot: ClaudeCodeQuotaSnapshot,
): Promise<void> => {
  // Stamped before the write so a replay on a lost race produces the same document.
  const fetchedAt = Date.now();
  let previousAccount!: ClaudeCodeAccountCredential;
  await repo.upstreams.saveState(upstreamId, current => {
    const state = readClaudeCodeUpstreamState(current);
    previousAccount = state.accounts[0];
    return replaceSoleAccount(state, account => ({
      ...account,
      quotaSnapshot: { fetchedAt, modelId, data: snapshot },
    }));
  });
  await recordUpstreamMetrics(repo, upstreamId, claudeCodeQuotaMetrics(snapshot), fetchedAt);
  const priorStatus = previousAccount.quotaSnapshot === null ? null : previousAccount.quotaSnapshot.data.status;
  // Log only on status transition so steady-state traffic does not flood logs.
  if (priorStatus !== snapshot.status) {
    logInfo('claude_code_quota_state_transition', {
      upstream_id: upstreamId,
      account_uuid: previousAccount.accountUuid,
      from_status: priorStatus,
      to_status: snapshot.status,
      reset_at_iso: snapshot.reset,
      representative_claim: snapshot.representativeClaim,
      model: modelId,
    });
  }
};

// Terminal flip from passive 400/403 sentinel observation. Returns the state
// unchanged if a sibling already flipped the account out of `active`, keeping
// the first diagnostic signal on the dashboard.
const persistClaudeCodeTerminalAccountState = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  terminalMessage: string,
  reason: string,
  upstreamStatus: number,
): Promise<void> => {
  const flippedAt = new Date().toISOString();
  let previousAccount!: ClaudeCodeAccountCredential;
  await repo.saveState(upstreamId, current => {
    const state = readClaudeCodeUpstreamState(current);
    previousAccount = state.accounts[0];
    if (previousAccount.state !== 'active') return state;
    return replaceSoleAccount(state, account => ({
      ...account,
      state: 'refresh_failed',
      stateMessage: terminalMessage,
      stateUpdatedAt: flippedAt,
      accessToken: null,
    }));
  });
  if (previousAccount.state !== 'active') return;
  logWarn('claude_code_account_state_flip', {
    upstream_id: upstreamId,
    account_uuid: previousAccount.accountUuid,
    from_state: previousAccount.state,
    to_state: 'refresh_failed',
    reason,
    upstream_status: upstreamStatus,
    message: terminalMessage,
  });
};

// Cohesive Claude Code `/v1/messages` dispatch stage:
// 1. Single fresh DB read + active-state (503) and cached-quota (429) gates before mimicry.
// 2. Pure Path A (CC-shaped passthrough) vs Path B (re-mimicry) wire prep ONCE.
// 3. Proxy-routed OAuth/setup-token lease via `resolveOAuthAccessToken` + OAuth-only 1x 401 retry.
// 4. Detached passive quota persistence (2xx/429) and synchronous 400/403 sentinel detection.
export const claudeCodeAnthropicMessagesDispatchRequestStage = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'claude-code:anthropic-messages:dispatch-request',
  request: {
    needs: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
    consumes: ['inbound.http.headers'],
    provides: {
      'outbound.http.url': required,
      'outbound.http.method': required,
      'outbound.http.headers': required,
      'outbound.http.body': required,
    },
  },
  response: {
    needs: {
      response: required,
      'outbound.http.head': required,
    },
  },
  shortCircuit: {
    response: required,
    'outbound.http.head': required,
    'outbound.http.dialStartedAt': optional,
  },
  execute: async (req, scope) => {
    const { 'inbound.http.headers': inboundHeaders, ...nextReq } = req;

    const abortedOutcome = (reason?: unknown): ClaudeCodeShortCircuitOutcome => ({
      'outbound.http.head': err(abortedHttpTransportFailure(scope.signal, reason)),
      response: err(abortedOperationError(scope.signal, reason)),
    });

    if (scope.signal.aborted) {
      return abortedOutcome();
    }

    const upstreamModelId = req.model.upstreamModelId;
    const upstreamsRepo = scope.services.repo.upstreams;

    const fresh = await upstreamsRepo.getById(req.upstream.id);
    if (!fresh) throw new Error(`Claude Code upstream ${req.upstream.id} disappeared mid-request`);
    const account = readClaudeCodeUpstreamState(fresh.state).accounts[0];

    if (account.state !== 'active') {
      return claudeCodeSynthetic503(
        `Claude Code account is ${account.state}: ${account.stateMessage}`,
      );
    }

    // A cached quota deadline avoids mimicry work and credential refreshes for deferred requests.
    const now = new Date();
    const resetIso = claudeCodeRateLimitedUntil(account.quotaSnapshot, now.getTime(), upstreamModelId);
    if (resetIso !== null) {
      return claudeCodeSynthetic429(
        `Claude Code upstream rate-limited until ${resetIso}`,
        resetIso,
        now,
      );
    }

    // Prepare wire headers and JSON body ONCE so a 401 retry reuses identical bytes.
    const filteredInbound = filterHeaders(inboundHeaders, name => isAllowedPassthroughHeader(name));
    const passthroughHeaders: HttpHeaders = req.anthropicBeta.length > 0
      ? setHeader(filteredInbound, 'anthropic-beta', req.anthropicBeta.join(','))
      : deleteHeader(filteredInbound, 'anthropic-beta');
    const looksShaped = isClaudeCodeShapedRequest({
      headers: new Headers(headersToPlainEntries(passthroughHeaders)),
      body: req.payload,
      upstreamModelId,
    });

    const shapedBody = looksShaped
      ? req.payload
      : applyClaudeCodeMimicry(req.payload, req.model, req.upstream.id);

    const baseHeaders: HttpHeaders = looksShaped
      ? (hasHeader(passthroughHeaders, 'content-type')
          ? passthroughHeaders
          : setHeader(passthroughHeaders, 'content-type', 'application/json'))
      : Object.entries(pickClaudeCodeHeaders(upstreamModelId));

    // Force `stream: true` regardless of caller intent: Floway's Anthropic
    // Messages egress always consumes SSE streams from Claude Code.
    const wireBody: HttpRequestBody = {
      kind: 'json',
      value: {
        ...shapedBody,
        model: upstreamModelId,
        stream: true,
      },
    };

    // Use raw proxy-routed fetcher so `/v1/oauth/token` never enters HTTP dumps or TTFT.
    const rawFetcher = scope.services.http.fetcher(req.upstream);
    const detach: OAuthDetach = worker => {
      scope.detach(async () => {
        await worker();
      });
    };

    const acquireLease = async (
      initialAccount?: ClaudeCodeAccountCredential,
    ): Promise<Result<ClaudeCodeAccessTokenLease, ClaudeCodeShortCircuitOutcome>> => {
      const authStartedAt = performance.now();
      try {
        const lease = await acquireClaudeCodeAccessTokenLease({
          upstreamId: req.upstream.id,
          repo: upstreamsRepo,
          fetcher: rawFetcher,
          signal: scope.signal,
          detach,
          ...(initialAccount === undefined ? {} : { initialAccount }),
        });
        return ok(lease);
      } catch (error) {
        if (scope.signal.aborted) {
          return err(abortedOutcome(error));
        }
        if (isOAuthTokenRateLimitError(error)) {
          return err(error.toErrorResponse());
        }
        if (error instanceof ClaudeCodeOAuthSessionTerminatedError) {
          return err(claudeCodeSynthetic503(`Claude Code refresh failed: ${error.upstreamMessage}`));
        }
        if (isFailoverTransportError(error)) {
          return err({
            'outbound.http.head': err({ kind: 'transport', error }),
            'outbound.http.dialStartedAt': authStartedAt,
            response: err({ kind: 'transport', error }),
          });
        }
        if (isAbortError(error)) {
          return err(abortedOutcome(error));
        }
        throw error;
      }
    };

    const initialLeaseResult = await acquireLease(account);
    if (!initialLeaseResult.ok) {
      return initialLeaseResult.error;
    }
    const lease = initialLeaseResult.value;

    const firstCall = scope.next({
      ...nextReq,
      'outbound.http.url': ANTHROPIC_MESSAGES_ENDPOINT,
      'outbound.http.method': 'POST',
      'outbound.http.headers': setHeader(baseHeaders, 'authorization', lease.authorizationHeader),
      'outbound.http.body': wireBody,
    });
    const firstRes = await firstCall;

    let finalRes = firstRes;
    if (
      !firstRes.response.ok
      && firstRes['outbound.http.head'].ok
      && firstRes['outbound.http.head'].value.status === 401
      && (firstRes.response.error.kind === 'protocol' || firstRes.response.error.kind === 'raw')
      && lease.tokenKind === 'oauth'
      && !lease.freshlyMinted
    ) {
      // Cached OAuth token rejected: cancel the prior child call, clear the
      // cached access token, mint a fresh one, and retry once with identical
      // prepared body/headers. Setup tokens never invalidate or retry on 401.
      scope.cancel(firstCall);
      if (scope.signal.aborted) {
        return abortedOutcome();
      }
      await lease.invalidate();
      if (scope.signal.aborted) {
        return abortedOutcome();
      }

      const retryLeaseResult = await acquireLease();
      if (!retryLeaseResult.ok) {
        return retryLeaseResult.error;
      }
      if (scope.signal.aborted) {
        return abortedOutcome();
      }

      finalRes = await scope.next({
        ...nextReq,
        'outbound.http.url': ANTHROPIC_MESSAGES_ENDPOINT,
        'outbound.http.method': 'POST',
        'outbound.http.headers': setHeader(baseHeaders, 'authorization', retryLeaseResult.value.authorizationHeader),
        'outbound.http.body': wireBody,
      });
    }

    if (finalRes['outbound.http.head'].ok) {
      const head = finalRes['outbound.http.head'].value;
      if ((head.status >= 200 && head.status < 300) || head.status === 429) {
        const snapshot = parseClaudeCodeQuotaHeaders(new Headers(headersToPlainEntries(head.headers)));
        if (Object.keys(snapshot.raw).length > 0) {
          scope.detach(async (services, log) => {
            try {
              await persistClaudeCodeQuotaSnapshot(
                services.repo,
                req.upstream.id,
                upstreamModelId,
                snapshot,
              );
            } catch (error) {
              log.warn('Claude Code quota snapshot persistence failed', {
                upstreamId: req.upstream.id,
                model: upstreamModelId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          });
        }
      }
    }

    if (
      !finalRes.response.ok
      && finalRes['outbound.http.head'].ok
      && (finalRes['outbound.http.head'].value.status === 400 || finalRes['outbound.http.head'].value.status === 403)
    ) {
      const status = finalRes['outbound.http.head'].value.status;
      const bodyText = extractErrorBodyText(finalRes.response.error);
      const sentinel = bodyText === null ? null : detectClaudeCodeTerminalSentinel(status, bodyText);
      if (sentinel !== null) {
        logWarn('claude_code_terminal_sentinel_detected', {
          upstream_id: req.upstream.id,
          upstream_status: status,
          reason: sentinel.reason,
        });
        scope.detach(async (services, log) => {
          try {
            await persistClaudeCodeTerminalAccountState(
              services.repo.upstreams,
              req.upstream.id,
              sentinel.message,
              sentinel.reason,
              status,
            );
          } catch (error) {
            log.warn('Claude Code terminal sentinel state flip failed', {
              upstreamId: req.upstream.id,
              upstreamStatus: status,
              reason: sentinel.reason,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
      }
    }

    return finalRes;
  },
});

import {
  acquireClaudeCodeAccessTokenLease,
  type ClaudeCodeAccessTokenLease,
} from '../../../../access-token.ts';
import { ClaudeCodeOAuthSessionTerminatedError } from '../../../../auth/oauth.ts';
import type { ClaudeCodeAccountCredential } from '../../../../state.ts';
import { claudeCodeSynthetic503 } from '../lib/errors.ts';
import { isAbortError, isFailoverTransportError } from '@floway-dev/http';
import {
  defineStep,
  err,
  ok,
  optional,
  required,
  service,
  setHeader,
  type Err,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import {
  abortedErrorResponse,
  isOAuthTokenRateLimitError,
  rawErrorResponse,
  transportErrorResponse,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OAuthDetach,
  type OperationError,
  type OperationErrorResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Acquires a proxy-routed OAuth or setup-token bearer lease, attaches sealed
// authorization headers, and performs one cache-invalidation retry when a
// cached OAuth token returns 401 while reusing the already-prepared body.
export const claudeCodeAuthenticateRequestStage = defineStep({
  name: 'claude-code:anthropic-messages:authenticate-request',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      'outbound.http.headers': required<HttpHeaders>(),
      'claudeCode.account': required<ClaudeCodeAccountCredential>(),
    },
    consumes: ['claudeCode.account'],
    provides: {
      'outbound.http.headers': required<HttpHeaders>(),
    },
  },
  response: {
    needs: {
      response: required<Result<unknown, OperationError<AnthropicErrorBody>>>(),
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    },
  },
  shortCircuit: {
    response: required<Err<OperationError<AnthropicErrorBody>>>(),
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    'outbound.http.dialStartedAt': optional<number>(),
  },
  execute: async (req, scope) => {
    const { 'claudeCode.account': account, ...nextReq } = req;

    if (scope.signal.aborted) {
      return abortedErrorResponse(scope.signal);
    }

    const upstreamsRepo = scope.services.repo.upstreams;
    // Call the raw proxy-routed fetcher directly so `/v1/oauth/token` stays
    // isolated from HTTP capture dumps and inference TTFT.
    const rawFetcher = scope.services.http.fetcher(req.upstream);
    const detach: OAuthDetach = worker => {
      scope.detach(async () => {
        await worker();
      });
    };

    const acquireLease = async (
      initialAccount?: ClaudeCodeAccountCredential,
    ): Promise<Result<ClaudeCodeAccessTokenLease, OperationErrorResponse<AnthropicErrorBody>>> => {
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
          return err(abortedErrorResponse(scope.signal, error));
        }
        if (isOAuthTokenRateLimitError(error)) {
          return err(rawErrorResponse(
            { status: error.status, headers: error.headers },
            error.body,
            error.dialStartedAt,
          ));
        }
        if (error instanceof ClaudeCodeOAuthSessionTerminatedError) {
          return err(claudeCodeSynthetic503(`Claude Code refresh failed: ${error.upstreamMessage}`));
        }
        if (isFailoverTransportError(error)) {
          return err(transportErrorResponse(error, authStartedAt));
        }
        if (isAbortError(error)) {
          return err(abortedErrorResponse(scope.signal, error));
        }
        throw error;
      }
    };

    const initialLeaseResult = await acquireLease(account);
    if (!initialLeaseResult.ok) {
      return initialLeaseResult.error;
    }
    const lease = initialLeaseResult.value;
    const baseHeaders = nextReq['outbound.http.headers'];

    const firstCall = scope.next({
      ...nextReq,
      'outbound.http.headers': setHeader(baseHeaders, 'authorization', lease.authorizationHeader),
    });
    const firstRes = await firstCall;

    if (
      !firstRes.response.ok
      && firstRes['outbound.http.head'].ok
      && firstRes['outbound.http.head'].value.status === 401
      && (firstRes.response.error.kind === 'protocol' || firstRes.response.error.kind === 'raw')
      && lease.tokenKind === 'oauth'
      && !lease.freshlyMinted
    ) {
      // Cached OAuth rejection: cancel the prior child call, clear the cached
      // access token, mint a fresh bearer, and retry once with identical
      // prepared request fields. Setup tokens remain untouched on 401.
      scope.cancel(firstCall);
      if (scope.signal.aborted) {
        return abortedErrorResponse(scope.signal);
      }
      await lease.invalidate();
      if (scope.signal.aborted) {
        return abortedErrorResponse(scope.signal);
      }

      const retryLeaseResult = await acquireLease();
      if (!retryLeaseResult.ok) {
        return retryLeaseResult.error;
      }
      if (scope.signal.aborted) {
        return abortedErrorResponse(scope.signal);
      }

      return await scope.next({
        ...nextReq,
        'outbound.http.headers': setHeader(baseHeaders, 'authorization', retryLeaseResult.value.authorizationHeader),
      });
    }

    return firstRes;
  },
});

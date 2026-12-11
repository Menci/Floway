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
  ok,
  required,
  service,
  setHeader,
  type Err,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBodyEx } from '@floway-dev/protocols/anthropic-messages';
import {
  abortedError,
  isOAuthTokenRateLimitError,
  rawError,
  transportError,
  type OAuthDetach,
  type OperationError,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Acquires a proxy-routed OAuth or setup-token bearer lease, attaches sealed
// authorization headers, and performs one cache-invalidation retry when a
// cached OAuth token returns 401 while reusing the already-prepared body.
export const claudeCodeAuthenticateRequestStage = defineStep({
  name: 'claude-code:authenticate-request',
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
      response: required<Result<unknown, OperationError<AnthropicErrorBodyEx>>>(),
    },
  },
  shortCircuit: {
    response: required<Err<OperationError<AnthropicErrorBodyEx>>>(),
  },
  execute: async (req, scope) => {
    const { 'claudeCode.account': account, ...nextReq } = req;

    if (scope.signal.aborted) {
      return { response: abortedError(scope.signal) };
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
    ): Promise<Result<ClaudeCodeAccessTokenLease, OperationError<AnthropicErrorBodyEx>>> => {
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
          return abortedError(scope.signal, error);
        }
        if (isOAuthTokenRateLimitError(error)) {
          return rawError(
            { status: error.status, headers: error.headers },
            error.body,
          );
        }
        if (error instanceof ClaudeCodeOAuthSessionTerminatedError) {
          return claudeCodeSynthetic503(`Claude Code refresh failed: ${error.upstreamMessage}`);
        }
        if (isFailoverTransportError(error)) {
          return transportError(error);
        }
        if (isAbortError(error)) {
          return abortedError(scope.signal, error);
        }
        throw error;
      }
    };

    const initialLeaseResult = await acquireLease(account);
    if (!initialLeaseResult.ok) {
      return { response: initialLeaseResult };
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
      && (firstRes.response.error.kind === 'protocol' || firstRes.response.error.kind === 'raw')
      && firstRes.response.error.head.status === 401
      && lease.tokenKind === 'oauth'
      && !lease.freshlyMinted
    ) {
      // Cached OAuth rejection: cancel the prior child call, clear the cached
      // access token, mint a fresh bearer, and retry once with identical
      // prepared request fields. Setup tokens remain untouched on 401.
      scope.cancel(firstCall);
      if (scope.signal.aborted) {
        return { response: abortedError(scope.signal) };
      }
      await lease.invalidate();
      if (scope.signal.aborted) {
        return { response: abortedError(scope.signal) };
      }

      const retryLeaseResult = await acquireLease();
      if (!retryLeaseResult.ok) {
        return { response: retryLeaseResult };
      }
      if (scope.signal.aborted) {
        return { response: abortedError(scope.signal) };
      }

      return await scope.next({
        ...nextReq,
        'outbound.http.headers': setHeader(baseHeaders, 'authorization', retryLeaseResult.value.authorizationHeader),
      });
    }

    return firstRes;
  },
});

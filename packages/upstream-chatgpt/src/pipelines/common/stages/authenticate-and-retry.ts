import {
  ChatGPTAccessOnlyCredentialError,
  chatgptPlanObservation,
  invalidateChatGPTAccessToken,
  mintChatGPTAccessToken,
  resolveChatGPTAccessToken,
  type ChatGPTPlanObservation,
} from '../../../access-token.ts';
import { ChatGPTOAuthSessionTerminatedError } from '../../../auth/oauth.ts';
import { chatgptPlanSupportsImages } from '../../../models.ts';
import {
  hasChatGPTQuotaReading,
  parseChatGPTQuotaHeaders,
  putChatGPTQuota,
} from '../../../quota.ts';
import {
  persistChatGPTRefreshTokenRotation,
  persistChatGPTTerminalState,
  type ChatGPTAccessTokenEntry,
} from '../../../state.ts';
import {
  chatgptOpSpace,
  type ChatGPTOp,
  type ChatGPTOpRequest,
} from '../../space.ts';
import {
  chatgptImageUnavailableError,
  chatgptSynthetic503,
  parseChatGPTUpstreamError,
} from '../lib/codex-request.ts';
import {
  err,
  headersToPlainEntries,
  ok,
  required,
  secret,
  setHeader,
  type HttpHeaders,
  type Result,
  type Step,
} from '@floway-dev/pipeline';
import {
  isOAuthTokenRateLimitError,
  OAuthRefreshTimeoutError,
  textProtocolError,
  UPSTREAM_OP_SLUG,
  type HttpResponseHead,
  type OAuthDetach,
  type OAuthTokenResolution,
  type ProtocolError,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export interface ChatGPTAuthenticateAndRetryOptions {
  readonly quotaPolicy: 'always' | 'when-present';
  readonly checkImagePlan?: boolean;
}

const mergeRetryPlan = (
  entry: ChatGPTAccessTokenEntry,
  fallback: ChatGPTPlanObservation | undefined,
): ChatGPTAccessTokenEntry => {
  if (entry.planType !== undefined || fallback === undefined || fallback.planType === '') return entry;
  return {
    ...entry,
    planType: fallback.planType,
    ...(fallback.observedAt === undefined ? {} : { planObservedAt: fallback.observedAt }),
  };
};

const abortedProtocolError = (signal: AbortSignal): ProtocolError => {
  const message = signal.reason instanceof Error
    ? signal.reason.message
    : 'Upstream request aborted';
  return textProtocolError(502, message, 'upstream');
};

// Consolidated pre-dial auth + 401 retry + quota observation stage shared across
// all ChatGPT backend operations. Wraps the OAuth bearer in `secret(...)`,
// publishes refresh flights via `scope.detach`, cancels prior child calls
// before retrying or returning in-place on 401, and persists quota observations
// via `scope.detach`.
export const createChatGPTAuthenticateAndRetryStage = <Op extends ChatGPTOp>(
  op: Op,
  options: ChatGPTAuthenticateAndRetryOptions,
): Step<ChatGPTOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = chatgptOpSpace(op);

  return space.stage.step({
    name: `chatgpt:${UPSTREAM_OP_SLUG[op]}:authenticate-and-retry`,
    request: {
      needs: {
        'http.headers': required,
        upstream: required,
        'chatgpt.account': required,
      },
      consumes: ['chatgpt.account'],
      provides: {
        'http.headers': required,
      },
    },
    response: {
      needs: {
        'http.head': required,
        response: required,
      },
    },
    shortCircuit: {
      'http.head': required,
      response: required,
    },
    execute: async (req, scope) => {
      const { 'chatgpt.account': { identity, account }, ...rest } = req;
      const accountId = identity.chatgptAccountId;
      const fallbackPlanType = identity.planType ?? undefined;

      const inPlaceError = (error: ProtocolError) => ({
        'http.head': null,
        response: err(error) as UpstreamResponse<Op>['response'],
      });

      if (account.state !== 'active') {
        return inPlaceError(chatgptSynthetic503(`ChatGPT upstream is ${account.state}`));
      }

      const upstreamsRepo = scope.services.repo.upstreams;
      const fetcher = scope.services.fetcher(req.upstream);
      const persistRotation = (newRefreshToken: string): Promise<void> =>
        persistChatGPTRefreshTokenRotation(upstreamsRepo, req.upstream.id, accountId, newRefreshToken, { onMissing: 'throw' });
      const persistTerminal = (newState: 'session_terminated' | 'refresh_failed', message: string): Promise<void> =>
        persistChatGPTTerminalState(upstreamsRepo, req.upstream.id, accountId, newState, message, { onMissing: 'throw' });
      const detach: OAuthDetach = worker => {
        scope.detach(async () => {
          await worker();
        });
      };

      const classifyAuthError = async (error: unknown): Promise<ProtocolError | null> => {
        if (isOAuthTokenRateLimitError(error)) {
          return error.toProtocolError();
        }
        if (error instanceof ChatGPTOAuthSessionTerminatedError) {
          await persistTerminal('refresh_failed', error.upstreamMessage);
          return chatgptSynthetic503(`ChatGPT refresh failed: ${error.upstreamMessage}`);
        }
        if (error instanceof ChatGPTAccessOnlyCredentialError) {
          return chatgptSynthetic503(error.message);
        }
        if (error instanceof OAuthRefreshTimeoutError) {
          return textProtocolError(502, error.message, 'upstream');
        }
        if (scope.signal.aborted) {
          return abortedProtocolError(scope.signal);
        }
        return null;
      };

      let initialResolution: OAuthTokenResolution<ChatGPTAccessTokenEntry>;
      try {
        initialResolution = await resolveChatGPTAccessToken(
          upstreamsRepo,
          req.upstream.id,
          accountId,
          (refreshToken, flightSignal) => mintChatGPTAccessToken(refreshToken, fetcher, persistRotation, flightSignal),
          false,
          { signal: scope.signal, detach },
        );
      } catch (error) {
        const protocolError = await classifyAuthError(error);
        if (protocolError !== null) return inPlaceError(protocolError);
        throw error;
      }

      // An account whose plan is unknown falls back to a fail-open sentinel:
      // the upstream gate only withholds images from an explicitly `free` plan.
      const effectivePlan: ChatGPTPlanObservation = chatgptPlanObservation(initialResolution.entry)
        ?? (fallbackPlanType === undefined ? { planType: '' } : { planType: fallbackPlanType });

      if (options.checkImagePlan === true && !chatgptPlanSupportsImages(effectivePlan.planType)) {
        return inPlaceError(chatgptImageUnavailableError());
      }

      const withAuthHeaders = (headers: HttpHeaders, token: string): HttpHeaders => {
        let next = setHeader(headers, 'authorization', secret(`Bearer ${token}`));
        // A null account id omits the header rather than sending an empty one:
        // the upstream reads absence as "whichever account this bearer belongs to".
        if (accountId !== null) {
          next = setHeader(next, 'chatgpt-account-id', accountId);
        }
        return next;
      };

      const observeQuota = (http: HttpResponseHead | null): void => {
        if (http === null) return;
        const isOk = http.status >= 200 && http.status < 300;
        const isRateLimited = http.status === 429;
        if (!isOk && !isRateLimited) return;
        const snapshot = parseChatGPTQuotaHeaders(new Headers(headersToPlainEntries(http.headers)), {
          now: new Date(),
          isRateLimited,
        });
        if (options.quotaPolicy === 'when-present' && !hasChatGPTQuotaReading(snapshot)) return;
        scope.detach(async services => {
          await putChatGPTQuota(services.repo, req.upstream.id, accountId, snapshot);
        });
      };

      const firstCall = scope.next({
        ...rest,
        'http.headers': withAuthHeaders(rest['http.headers'], initialResolution.entry.token),
      });
      const firstRes = await firstCall;

      if (firstRes['http.head']?.status !== 401 || firstRes.response.ok) {
        observeQuota(firstRes['http.head']);
        return firstRes;
      }

      const firstErr = parseChatGPTUpstreamError(firstRes.response.error.body);
      if (account.refresh_token === null) {
        // An access-only credential cannot recover from a rejected bearer, so
        // the row is marked best-effort — a storage failure must never replace
        // the upstream status, headers, or body the caller needs to diagnose.
        try {
          await persistTerminal('session_terminated', firstErr.message);
        } catch {
          // The upstream response remains authoritative.
        }
        return firstRes;
      }

      if (firstErr.code === 'token_invalidated') {
        scope.cancel(firstCall);
        await persistTerminal('session_terminated', firstErr.message);
        return inPlaceError(chatgptSynthetic503(`ChatGPT session terminated: ${firstErr.message}`));
      }

      // Cancel the prior 401 child call before rotating credentials and
      // retrying or returning an in-place error.
      scope.cancel(firstCall);

      const refreshForRetry = async (): Promise<Result<ChatGPTAccessTokenEntry, ProtocolError>> => {
        try {
          const retained = await invalidateChatGPTAccessToken(
            upstreamsRepo,
            req.upstream.id,
            accountId,
            initialResolution.entry.token,
          );
          if (retained !== null) return ok(retained);
          const fallback = options.checkImagePlan === true
            ? (effectivePlan.planType !== '' ? effectivePlan : undefined)
            : (chatgptPlanObservation(initialResolution.entry) ?? undefined);
          const forced = await resolveChatGPTAccessToken(
            upstreamsRepo,
            req.upstream.id,
            accountId,
            async (refreshToken, flightSignal) => {
              const minted = await mintChatGPTAccessToken(refreshToken, fetcher, persistRotation, flightSignal);
              return mergeRetryPlan(minted, fallback);
            },
            true,
            { signal: scope.signal, detach },
          );
          return ok(forced.entry);
        } catch (error) {
          const protocolError = await classifyAuthError(error);
          if (protocolError !== null) return err(protocolError);
          throw error;
        }
      };

      const refreshed = await refreshForRetry();
      if (!refreshed.ok) {
        return inPlaceError(refreshed.error);
      }

      if (options.checkImagePlan === true) {
        const refreshedPlan = chatgptPlanObservation(refreshed.value) ?? effectivePlan;
        if (!chatgptPlanSupportsImages(refreshedPlan.planType)) {
          return inPlaceError(chatgptImageUnavailableError());
        }
      }

      const retryCall = scope.next({
        ...rest,
        'http.headers': withAuthHeaders(rest['http.headers'], refreshed.value.token),
      });
      const retryRes = await retryCall;

      if (retryRes['http.head']?.status === 401 && !retryRes.response.ok) {
        const retryErr = parseChatGPTUpstreamError(retryRes.response.error.body);
        if (retryErr.code === 'token_invalidated') {
          scope.cancel(retryCall);
          await persistTerminal('session_terminated', retryErr.message);
          return inPlaceError(chatgptSynthetic503(`ChatGPT session terminated: ${retryErr.message}`));
        }
      }

      observeQuota(retryRes['http.head']);
      return retryRes;
    },
  });
};

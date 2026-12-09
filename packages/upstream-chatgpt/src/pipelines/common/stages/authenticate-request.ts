import {
  acquireChatGPTAccessTokenLease,
  ChatGPTAccessOnlyCredentialError,
  chatgptPlanObservation,
  mintChatGPTAccessToken,
  type ChatGPTAccessTokenLease,
  type ChatGPTPlanObservation,
} from '../../../access-token.ts';
import { ChatGPTOAuthSessionTerminatedError } from '../../../auth/oauth.ts';
import { chatgptPlanSupportsImages } from '../../../models.ts';
import {
  persistChatGPTRefreshTokenRotation,
  persistChatGPTTerminalState,
  type ChatGPTAccessTokenEntry,
} from '../../../state.ts';
import {
  chatgptOpSpaces,
  type ChatGPTOp,
  type ChatGPTOpRequest,
} from '../../space.ts';
import {
  chatgptImageUnavailableError,
  chatgptSynthetic503,
  parseChatGPTUpstreamError,
} from '../lib/codex-request.ts';
import { isAbortError, isFailoverTransportError } from '@floway-dev/http';
import {
  err,
  ok,
  optional,
  required,
  secret,
  setHeader,
  type HttpHeaders,
  type Result,
  type Secret,
  type Step,
} from '@floway-dev/pipeline';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  abortedErrorResponse,
  isOAuthTokenRateLimitError,
  rawErrorResponse,
  transportErrorResponse,
  UPSTREAM_OPS,
  type OAuthDetach,
  type OperationErrorResponse,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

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

// Shared ChatGPT authentication step builder with one static port signature:
// acquires proxy-routed OAuth token leases, enforces optional image-plan
// eligibility, attaches sealed `Authorization` plus `chatgpt-account-id`, and
// executes 3-way 401 recovery (access-only passthrough, `token_invalidated`
// terminal 503, and single refresh retry reusing prepared request bytes).
const defineChatGPTAuthenticateRequestStage = <Op extends ChatGPTOp>(
  op: Op,
  options: {
    readonly checkImagePlan: boolean;
  },
): Step<ChatGPTOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  chatgptOpSpaces[op].stage.step({
    name: `chatgpt:${UPSTREAM_OPS[op].slug}:authenticate-request`,
    request: {
      needs: {
        upstream: required,
        'outbound.http.headers': required,
        'chatgpt.account': required,
      },
      consumes: ['chatgpt.account'],
      provides: {
        'outbound.http.headers': required,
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
      const { 'chatgpt.account': activeAccount, ...nextReq } = req;

      if (scope.signal.aborted) {
        return abortedErrorResponse(scope.signal);
      }

      const { identity, account } = activeAccount;
      const accountId = identity.chatgptAccountId;
      const fallbackPlanType = identity.planType ?? undefined;
      const upstreamsRepo = scope.services.repo.upstreams;
      const baseHeaders = nextReq['outbound.http.headers'];

      // Call the raw proxy-routed fetcher directly so `/oauth/token` stays
      // isolated from HTTP capture dumps and inference TTFT.
      const rawFetcher = scope.services.http.fetcher(req.upstream);
      const persistRotation = (newRefreshToken: string): Promise<void> =>
        persistChatGPTRefreshTokenRotation(upstreamsRepo, req.upstream.id, accountId, newRefreshToken, { onMissing: 'throw' });
      const persistTerminal = (newState: 'session_terminated' | 'refresh_failed', message: string): Promise<void> =>
        persistChatGPTTerminalState(upstreamsRepo, req.upstream.id, accountId, newState, message, { onMissing: 'throw' });
      const detach: OAuthDetach = worker => {
        scope.detach(async () => {
          await worker();
        });
      };

      const classifyAuthError = async (
        error: unknown,
        authStartedAt: number,
      ): Promise<OperationErrorResponse<OpenAIErrorBody> | null> => {
        if (scope.signal.aborted) {
          return abortedErrorResponse(scope.signal, error);
        }
        if (isOAuthTokenRateLimitError(error)) {
          return rawErrorResponse(
            { status: error.status, headers: error.headers },
            error.body,
            error.dialStartedAt,
          );
        }
        if (error instanceof ChatGPTOAuthSessionTerminatedError) {
          await persistTerminal('refresh_failed', error.upstreamMessage);
          return chatgptSynthetic503(`ChatGPT refresh failed: ${error.upstreamMessage}`);
        }
        if (error instanceof ChatGPTAccessOnlyCredentialError) {
          return chatgptSynthetic503(error.message);
        }
        if (isFailoverTransportError(error)) {
          return transportErrorResponse(error, authStartedAt);
        }
        if (isAbortError(error)) {
          return abortedErrorResponse(scope.signal, error);
        }
        return null;
      };

      let initialLease: ChatGPTAccessTokenLease;
      const initialAuthStartedAt = performance.now();
      try {
        initialLease = await acquireChatGPTAccessTokenLease(
          upstreamsRepo,
          req.upstream.id,
          accountId,
          (refreshToken, flightSignal) => mintChatGPTAccessToken(refreshToken, rawFetcher, persistRotation, flightSignal),
          false,
          { signal: scope.signal, detach, initialAccount: account },
        );
      } catch (error) {
        const authOutcome = await classifyAuthError(error, initialAuthStartedAt);
        if (authOutcome !== null) return authOutcome;
        throw error;
      }

      // Accounts with an unknown plan use a fail-open sentinel so the image
      // gate restricts access strictly when the observed plan is `free`.
      const effectivePlan: ChatGPTPlanObservation = chatgptPlanObservation(initialLease.entry)
        ?? (fallbackPlanType === undefined ? { planType: '' } : { planType: fallbackPlanType });

      if (options.checkImagePlan && !chatgptPlanSupportsImages(effectivePlan.planType)) {
        return chatgptImageUnavailableError();
      }

      const withAuthHeaders = (headers: HttpHeaders, authorizationHeader: Secret<string>): HttpHeaders => {
        let next = setHeader(headers, 'authorization', authorizationHeader);
        // A null account id leaves `chatgpt-account-id` absent so upstream
        // resolves whichever account owns the bearer token.
        if (accountId !== null) {
          next = setHeader(next, 'chatgpt-account-id', accountId);
        }
        return next;
      };

      const firstCall = scope.next({
        ...nextReq,
        'outbound.http.headers': withAuthHeaders(baseHeaders, initialLease.authorizationHeader),
      });
      const firstRes = await firstCall;

      if (
        firstRes.response.ok
        || !firstRes['outbound.http.head'].ok
        || firstRes['outbound.http.head'].value.status !== 401
        || firstRes.response.error.kind === 'transport'
        || firstRes.response.error.kind === 'aborted'
      ) {
        return firstRes;
      }

      const firstErr = parseChatGPTUpstreamError(firstRes.response.error);
      if (account.refresh_token === null) {
        // Access-only credentials mark terminal state on a best-effort basis
        // so the upstream 401 status, headers, and body remain authoritative.
        try {
          await persistTerminal('session_terminated', firstErr.message);
        } catch {
          // Preserve the upstream 401 response even when persistence throws.
        }
        return firstRes;
      }

      if (firstErr.code === 'token_invalidated') {
        scope.cancel(firstCall);
        await persistTerminal('session_terminated', firstErr.message);
        return chatgptSynthetic503(`ChatGPT session terminated: ${firstErr.message}`);
      }

      scope.cancel(firstCall);
      if (scope.signal.aborted) {
        return abortedErrorResponse(scope.signal);
      }

      const resolveRetryToken = async (): Promise<Result<{
        readonly entry: ChatGPTAccessTokenEntry;
        readonly authorizationHeader: Secret<string>;
      }, OperationErrorResponse<OpenAIErrorBody>>> => {
        const retryAuthStartedAt = performance.now();
        try {
          const sibling = await initialLease.invalidateAndCheckSibling();
          if (scope.signal.aborted) {
            return err(abortedErrorResponse(scope.signal));
          }
          if (sibling !== null) {
            return ok({ entry: sibling, authorizationHeader: secret(`Bearer ${sibling.token}`) });
          }
          const fallback = options.checkImagePlan
            ? (effectivePlan.planType !== '' ? effectivePlan : undefined)
            : (chatgptPlanObservation(initialLease.entry) ?? undefined);
          const retryLease = await acquireChatGPTAccessTokenLease(
            upstreamsRepo,
            req.upstream.id,
            accountId,
            async (refreshToken, flightSignal) => {
              const minted = await mintChatGPTAccessToken(refreshToken, rawFetcher, persistRotation, flightSignal);
              return mergeRetryPlan(minted, fallback);
            },
            true,
            { signal: scope.signal, detach },
          );
          if (scope.signal.aborted) {
            return err(abortedErrorResponse(scope.signal));
          }
          return ok({ entry: retryLease.entry, authorizationHeader: retryLease.authorizationHeader });
        } catch (error) {
          const authOutcome = await classifyAuthError(error, retryAuthStartedAt);
          if (authOutcome !== null) return err(authOutcome);
          throw error;
        }
      };

      const retryToken = await resolveRetryToken();
      if (!retryToken.ok) {
        return retryToken.error;
      }

      if (options.checkImagePlan) {
        const refreshedPlan = chatgptPlanObservation(retryToken.value.entry) ?? effectivePlan;
        if (!chatgptPlanSupportsImages(refreshedPlan.planType)) {
          return chatgptImageUnavailableError();
        }
      }

      const retryCall = scope.next({
        ...nextReq,
        'outbound.http.headers': withAuthHeaders(baseHeaders, retryToken.value.authorizationHeader),
      });
      const retryRes = await retryCall;

      if (
        !retryRes.response.ok
        && retryRes['outbound.http.head'].ok
        && retryRes['outbound.http.head'].value.status === 401
        && (retryRes.response.error.kind === 'protocol' || retryRes.response.error.kind === 'raw')
      ) {
        const retryErr = parseChatGPTUpstreamError(retryRes.response.error);
        if (retryErr.code === 'token_invalidated') {
          scope.cancel(retryCall);
          await persistTerminal('session_terminated', retryErr.message);
          return chatgptSynthetic503(`ChatGPT session terminated: ${retryErr.message}`);
        }
      }

      return retryRes;
    },
  });

export type ChatGPTAuthenticateRequestStageMap = {
  readonly [Op in ChatGPTOp]: Step<ChatGPTOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
};

export const chatgptAuthenticateRequestStages: ChatGPTAuthenticateRequestStageMap = Object.freeze({
  openaiResponses: defineChatGPTAuthenticateRequestStage('openaiResponses', { checkImagePlan: false }),
  openaiResponsesCompact: defineChatGPTAuthenticateRequestStage('openaiResponsesCompact', { checkImagePlan: false }),
  alphaSearch: defineChatGPTAuthenticateRequestStage('alphaSearch', { checkImagePlan: false }),
  openaiImagesGenerations: defineChatGPTAuthenticateRequestStage('openaiImagesGenerations', { checkImagePlan: true }),
  openaiImagesEdits: defineChatGPTAuthenticateRequestStage('openaiImagesEdits', { checkImagePlan: true }),
});

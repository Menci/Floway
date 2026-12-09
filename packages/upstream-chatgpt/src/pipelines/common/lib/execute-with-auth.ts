import {
  chatgptImageUnavailableError,
  chatgptSynthetic503,
  parseChatGPTUpstreamError,
  readChatGPTActiveAccount,
  type ChatGPTActiveAccount,
} from './codex-request.ts';
import {
  acquireChatGPTAccessTokenLease,
  ChatGPTAccessOnlyCredentialError,
  chatgptPlanObservation,
  isChatGPTAccessTokenUsable,
  mintChatGPTAccessToken,
  type ChatGPTAccessTokenLease,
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
  type ChatGPTAccountCredential,
} from '../../../state.ts';
import { isAbortError, isFailoverTransportError } from '@floway-dev/http';
import {
  err,
  headersToPlainEntries,
  ok,
  secret,
  setHeader,
  type HttpHeaders,
  type Result,
  type Secret,
  type StageScope,
} from '@floway-dev/pipeline';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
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
  type OutboundHttpRequest,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface ChatGPTChildResponse {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly response: Result<unknown, OperationError<unknown>>;
}

export interface ExecuteWithChatGPTAuthOptions<TChildRes extends ChatGPTChildResponse> {
  readonly upstream: UpstreamSnapshot;
  readonly checkImagePlan?: boolean;
  readonly buildRequest: (activeAccount: ChatGPTActiveAccount) => OutboundHttpRequest;
  readonly dispatch: (wire: OutboundHttpRequest) => Promise<TChildRes>;
  readonly cancel: (call: Promise<TChildRes>) => void;
  readonly scope: Pick<StageScope<UpstreamServices>, 'services' | 'signal' | 'detach'>;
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

const unusableAccessOnlyReason = (account: ChatGPTAccountCredential): string | null => {
  if (account.refresh_token !== null) return null;
  if (account.accessToken !== null && isChatGPTAccessTokenUsable(account.accessToken, false)) {
    return null;
  }
  if (account.accessToken !== null && account.accessToken.expiresAt !== null && account.accessToken.expiresAt <= Date.now()) {
    return 'ChatGPT access token has expired and cannot be refreshed; re-import the credential';
  }
  return 'ChatGPT access-only credential has no usable access token; re-import the credential';
};

// Shared execution scaffold for all 5 ChatGPT operations:
// 1. Single fresh DB read + pre-shaping inactive/unusable access-only 503 gates.
// 2. Callback shapes wire URL, op-scoped headers, and body ONCE.
// 3. Proxy-routed OAuth token lease via `resolveOAuthAccessToken` (no dump/TTFT leakage).
// 4. 3-way 401 handling (access-only verbatim, `token_invalidated` -> 503, 1x refresh retry).
// 5. Uniform `when-present` detached `x-codex-*` quota observation on 2xx/429.
export const executeWithChatGPTAuth = async <TChildRes extends ChatGPTChildResponse>(
  options: ExecuteWithChatGPTAuthOptions<TChildRes>,
): Promise<TChildRes | OperationErrorResponse<OpenAIErrorBody>> => {
  const { upstream, scope } = options;
  const upstreamsRepo = scope.services.repo.upstreams;

  if (scope.signal.aborted) {
    return abortedErrorResponse(scope.signal);
  }

  const activeAccount = await readChatGPTActiveAccount(upstreamsRepo, upstream);
  const { identity, account } = activeAccount;
  const accountId = identity.chatgptAccountId;
  const fallbackPlanType = identity.planType ?? undefined;

  if (account.state !== 'active') {
    return chatgptSynthetic503(`ChatGPT upstream is ${account.state}`);
  }

  const accessOnlyFailure = unusableAccessOnlyReason(account);
  if (accessOnlyFailure !== null) {
    return chatgptSynthetic503(accessOnlyFailure);
  }

  const prepared = options.buildRequest(activeAccount);

  // Use raw proxy-routed fetcher so `/oauth/token` never enters HTTP dumps or TTFT.
  const rawFetcher = scope.services.http.fetcher(upstream);
  const persistRotation = (newRefreshToken: string): Promise<void> =>
    persistChatGPTRefreshTokenRotation(upstreamsRepo, upstream.id, accountId, newRefreshToken, { onMissing: 'throw' });
  const persistTerminal = (newState: 'session_terminated' | 'refresh_failed', message: string): Promise<void> =>
    persistChatGPTTerminalState(upstreamsRepo, upstream.id, accountId, newState, message, { onMissing: 'throw' });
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
      upstream.id,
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

  // An account whose plan is unknown falls back to a fail-open sentinel:
  // the upstream gate only withholds images from an explicitly `free` plan.
  const effectivePlan: ChatGPTPlanObservation = chatgptPlanObservation(initialLease.entry)
    ?? (fallbackPlanType === undefined ? { planType: '' } : { planType: fallbackPlanType });

  if (options.checkImagePlan === true && !chatgptPlanSupportsImages(effectivePlan.planType)) {
    return chatgptImageUnavailableError();
  }

  const withAuthHeaders = (headers: HttpHeaders, authorizationHeader: Secret<string>): HttpHeaders => {
    let next = setHeader(headers, 'authorization', authorizationHeader);
    // A null account id omits the header rather than sending an empty one:
    // the upstream reads absence as "whichever account this bearer belongs to".
    if (accountId !== null) {
      next = setHeader(next, 'chatgpt-account-id', accountId);
    }
    return next;
  };

  const observeQuota = (headResult: Result<HttpResponseHead, HttpTransportFailure>): void => {
    if (!headResult.ok) return;
    const head = headResult.value;
    const isOk = head.status >= 200 && head.status < 300;
    const isRateLimited = head.status === 429;
    if (!isOk && !isRateLimited) return;
    const snapshot = parseChatGPTQuotaHeaders(new Headers(headersToPlainEntries(head.headers)), {
      now: new Date(),
      isRateLimited,
    });
    if (!hasChatGPTQuotaReading(snapshot)) return;
    scope.detach(async (services, log) => {
      try {
        await putChatGPTQuota(services.repo, upstream.id, accountId, snapshot);
      } catch (error) {
        log.warn('ChatGPT quota snapshot persistence failed', {
          upstreamId: upstream.id,
          accountId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };

  const firstCall = options.dispatch({
    ...prepared,
    headers: withAuthHeaders(prepared.headers, initialLease.authorizationHeader),
  });
  const firstRes = await firstCall;

  if (
    firstRes.response.ok
    || !firstRes['outbound.http.head'].ok
    || firstRes['outbound.http.head'].value.status !== 401
    || firstRes.response.error.kind === 'transport'
    || firstRes.response.error.kind === 'aborted'
  ) {
    observeQuota(firstRes['outbound.http.head']);
    return firstRes;
  }

  const firstErr = parseChatGPTUpstreamError(firstRes.response.error);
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
    options.cancel(firstCall);
    await persistTerminal('session_terminated', firstErr.message);
    return chatgptSynthetic503(`ChatGPT session terminated: ${firstErr.message}`);
  }

  // Cancel the prior 401 child call before rotating credentials and retrying once.
  options.cancel(firstCall);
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
      const fallback = options.checkImagePlan === true
        ? (effectivePlan.planType !== '' ? effectivePlan : undefined)
        : (chatgptPlanObservation(initialLease.entry) ?? undefined);
      const retryLease = await acquireChatGPTAccessTokenLease(
        upstreamsRepo,
        upstream.id,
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

  if (options.checkImagePlan === true) {
    const refreshedPlan = chatgptPlanObservation(retryToken.value.entry) ?? effectivePlan;
    if (!chatgptPlanSupportsImages(refreshedPlan.planType)) {
      return chatgptImageUnavailableError();
    }
  }

  const retryCall = options.dispatch({
    ...prepared,
    headers: withAuthHeaders(prepared.headers, retryToken.value.authorizationHeader),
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
      options.cancel(retryCall);
      await persistTerminal('session_terminated', retryErr.message);
      return chatgptSynthetic503(`ChatGPT session terminated: ${retryErr.message}`);
    }
  }

  observeQuota(retryRes['outbound.http.head']);
  return retryRes;
};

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
  chatgptImageUnavailableError,
  chatgptSynthetic503,
  parseChatGPTUpstreamError,
  readChatGPTActiveAccount,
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
  type Stage,
} from '@floway-dev/pipeline';
import {
  defineUpstreamOpFacts,
  isOAuthTokenRateLimitError,
  OAuthRefreshTimeoutError,
  textProtocolError,
  type HttpResponseFact,
  type OAuthDetach,
  type OAuthTokenResolution,
  type ProtocolError,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamRequestFacts,
  type UpstreamResponseFacts,
  type UpstreamServices,
} from '@floway-dev/upstream';

export interface ChatGPTAuthAndRetryOptions {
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
// publishes refresh flights via `scope.detach`, discards prior child calls
// before retrying or returning in-place on 401, and persists quota observations
// via `scope.detach`.
export const createChatGPTAuthAndRetryStage = <Op extends UpstreamOp>(
  op: Op,
  options: ChatGPTAuthAndRetryOptions,
): Stage<UpstreamRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'> => {
  const space = defineUpstreamOpFacts<Op>();

  return space.defineStage({
    name: `chatgpt:${op}:auth-retry`,
    through: {
      request: {
        needs: {
          'http.headers': required,
          upstream: required,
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
      const { identity, account } = await readChatGPTActiveAccount(
        scope.services.repo.upstreams,
        facts.upstream,
      );
      const accountId = identity.chatgptAccountId;
      const fallbackPlanType = identity.planType ?? undefined;

      const inPlaceError = (error: ProtocolError) => ({
        http: null,
        outcome: { kind: 'error', error } as UpstreamOutcome<Op>,
      });

      if (account.state !== 'active') {
        return inPlaceError(chatgptSynthetic503(`ChatGPT upstream is ${account.state}`));
      }

      const upstreamsRepo = scope.services.repo.upstreams;
      const fetcher = scope.services.fetcher(facts.upstream);
      const persistRotation = (newRefreshToken: string): Promise<void> =>
        persistChatGPTRefreshTokenRotation(upstreamsRepo, facts.upstream.id, accountId, newRefreshToken, { onMissing: 'throw' });
      const persistTerminal = (newState: 'session_terminated' | 'refresh_failed', message: string): Promise<void> =>
        persistChatGPTTerminalState(upstreamsRepo, facts.upstream.id, accountId, newState, message, { onMissing: 'throw' });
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
          facts.upstream.id,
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

      const observeQuota = (http: HttpResponseFact | null): void => {
        if (http === null) return;
        const isOk = http.status >= 200 && http.status < 300;
        const isRateLimited = http.status === 429;
        if (!isOk && !isRateLimited) return;
        const snapshot = parseChatGPTQuotaHeaders(new Headers(headersToPlainEntries(http.headers)), {
          now: new Date(),
          isRateLimited,
        });
        if (options.quotaPolicy === 'when-present' && !hasChatGPTQuotaReading(snapshot)) return;
        scope.detach(async workerScope => {
          await putChatGPTQuota(workerScope.services.repo, facts.upstream.id, accountId, snapshot);
        });
      };

      const firstCall = scope.next({
        ...facts,
        'http.headers': withAuthHeaders(facts['http.headers'], initialResolution.entry.token),
      });
      const firstRes = await firstCall;

      if (firstRes.http?.status !== 401 || firstRes.outcome.kind !== 'error') {
        observeQuota(firstRes.http);
        return firstRes;
      }

      const firstErr = parseChatGPTUpstreamError(firstRes.outcome.error.body);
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
        scope.abort(firstCall).discard();
        await persistTerminal('session_terminated', firstErr.message);
        return inPlaceError(chatgptSynthetic503(`ChatGPT session terminated: ${firstErr.message}`));
      }

      // Discard the prior 401 child call before rotating credentials and
      // retrying or returning an in-place error.
      scope.abort(firstCall).discard();

      const refreshForRetry = async (): Promise<Result<ChatGPTAccessTokenEntry, ProtocolError>> => {
        try {
          const retained = await invalidateChatGPTAccessToken(
            upstreamsRepo,
            facts.upstream.id,
            accountId,
            initialResolution.entry.token,
          );
          if (retained !== null) return ok(retained);
          const fallback = options.checkImagePlan === true
            ? (effectivePlan.planType !== '' ? effectivePlan : undefined)
            : (chatgptPlanObservation(initialResolution.entry) ?? undefined);
          const forced = await resolveChatGPTAccessToken(
            upstreamsRepo,
            facts.upstream.id,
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
        ...facts,
        'http.headers': withAuthHeaders(facts['http.headers'], refreshed.value.token),
      });
      const retryRes = await retryCall;

      if (retryRes.http?.status === 401 && retryRes.outcome.kind === 'error') {
        const retryErr = parseChatGPTUpstreamError(retryRes.outcome.error.body);
        if (retryErr.code === 'token_invalidated') {
          scope.abort(retryCall).discard();
          await persistTerminal('session_terminated', retryErr.message);
          return inPlaceError(chatgptSynthetic503(`ChatGPT session terminated: ${retryErr.message}`));
        }
      }

      observeQuota(retryRes.http);
      return retryRes;
    },
  });
};

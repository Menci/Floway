import {
  ChatGPTAccessOnlyCredentialError,
  chatgptPlanObservation,
  resolveChatGPTAccessToken,
  type ChatGPTAccessTokenEntry,
  type ChatGPTPlanObservation,
} from '../../../access-token.ts';
import {
  ChatGPTOAuthSessionTerminatedError,
  isChatGPTOAuthRequestError,
} from '../../../auth/oauth.ts';
import { chatgptPlanSupportsImages } from '../../../models.ts';
import {
  persistChatGPTTerminalState,
  type ChatGPTAccountCredential,
} from '../../../state.ts';
import {
  chatgptImageUnavailableError,
  chatgptUnavailableError,
  parseChatGPT401Body,
  readChatGPTActiveAccount,
} from '../lib/account.ts';
import { setHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { required, secret, type ManagedStream, type ProducerScope } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  abortReasonMessage,
  upstreamOperationFacts,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamRequestEntry,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStreamItem,
} from '@floway-dev/upstream';

export interface PreparedChatGPTHttpRequest<Context = undefined> {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array | null;
  readonly context?: Context;
}

export type ChatGPTStreamWrapper<Op extends UpstreamOperation, Context> = (
  stream: ManagedStream<UpstreamStreamItem<Op>, ProtocolStreamError<HttpStreamError>>,
  context: Context | undefined,
  scope: ProducerScope<UpstreamServices>,
) => ManagedStream<UpstreamStreamItem<Op>, ProtocolStreamError<HttpStreamError>>;

export interface ChatGPTAuthorizeAndRetryStageOptions<Op extends UpstreamOperation, Context = undefined> {
  readonly name?: string;
  readonly requireImagePlan?: boolean;
  readonly prepare: (
    facts: UpstreamRequestEntry<Op>,
    openaiDeviceId: string,
  ) => PreparedChatGPTHttpRequest<Context>;
  readonly wrapStream?: ChatGPTStreamWrapper<Op, Context>;
}

const localErrorAnswer = <Op extends UpstreamOperation>(error: ProtocolError): {
  readonly http: null;
  readonly outcome: UpstreamOutcome<Op>;
} => ({
  http: null,
  outcome: { kind: 'error', error },
});

const withChatGPTAuthHeaders = (
  headers: HttpHeaders,
  accessToken: string,
  accountId: string | null,
): HttpHeaders => {
  const withAuth = setHeader(headers, 'authorization', secret(`Bearer ${accessToken}`));
  // A null account id omits the header rather than sending an empty one: the
  // upstream reads absence as "whichever account this bearer belongs to".
  return accountId === null ? withAuth : setHeader(withAuth, 'chatgpt-account-id', accountId);
};

const isUpstream401 = <Op extends UpstreamOperation>(back: {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
}): back is {
  readonly http: HttpResponseFact | null;
  readonly outcome: { readonly kind: 'error'; readonly error: ProtocolError };
} => back.outcome.kind === 'error'
  && back.outcome.error.source === 'upstream'
  && (back.outcome.error.status ?? back.http?.status) === 401;

const acquireTokenOrLocalError = async (
  upstream: UpstreamSnapshot,
  accountId: string | null,
  scope: ProducerScope<UpstreamServices>,
  options: {
    readonly preloadedAccount?: ChatGPTAccountCredential;
    readonly failedAccessToken?: string;
    readonly fallbackPlan?: ChatGPTPlanObservation;
  },
): Promise<{ readonly ok: true; readonly entry: ChatGPTAccessTokenEntry } | { readonly ok: false; readonly error: ProtocolError }> => {
  try {
    const resolved = await resolveChatGPTAccessToken({
      upstreamId: upstream.id,
      accountId,
      repo: scope.services.repo.upstreams,
      resolveFetcher: () => scope.services.fetcher(upstream, { purpose: 'auxiliary' }),
      ...(options.preloadedAccount === undefined ? {} : { preloadedAccount: options.preloadedAccount }),
      ...(options.failedAccessToken === undefined ? {} : { failedAccessToken: options.failedAccessToken }),
      ...(options.fallbackPlan === undefined ? {} : { fallbackPlan: options.fallbackPlan }),
      signal: scope.signal,
      detach: worker => scope.detach(async () => {
        await worker();
      }),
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
    return { ok: true, entry: resolved.value };
  } catch (error) {
    if (error instanceof ChatGPTOAuthSessionTerminatedError) {
      return { ok: false, error: chatgptUnavailableError(`ChatGPT refresh failed: ${error.upstreamMessage}`) };
    }
    if (error instanceof ChatGPTAccessOnlyCredentialError) {
      return { ok: false, error: chatgptUnavailableError(error.message) };
    }
    if (isChatGPTOAuthRequestError(error)) {
      return {
        ok: false,
        error: chatgptUnavailableError(error instanceof Error ? error.message : String(error), 502),
      };
    }
    throw error;
  }
};

// Consolidated pre-dial stage: loads the active account from the runtime repo,
// mints or reuses its OAuth bearer token, builds the wire request once, seals
// Authorization with `secret(...)`, and handles 401 invalidation/retry without
// placing volatile credentials or DB state into pipeline facts.
export const createAuthorizeAndRetryStage = <Op extends UpstreamOperation, Context = undefined>(
  options: ChatGPTAuthorizeAndRetryStageOptions<Op, Context>,
) => {
  const requireImagePlan = options.requireImagePlan ?? false;

  const finalize = <
    T extends { readonly http: HttpResponseFact | null; readonly outcome: UpstreamOutcome<Op> },
  >(
    back: T,
    prepared: PreparedChatGPTHttpRequest<Context>,
    scope: ProducerScope<UpstreamServices>,
  ): T => {
    if (options.wrapStream === undefined || back.outcome.kind !== 'stream') {
      return back;
    }
    return {
      ...back,
      outcome: {
        kind: 'stream',
        stream: options.wrapStream(back.outcome.stream, prepared.context, scope),
      },
    };
  };

  return upstreamOperationFacts<Op>().defineStage({
    name: options.name ?? 'chatgpt:authorize-and-retry',
    through: {
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModel>(),
          payload: required<UpstreamPayload<Op>>(),
        },
        provides: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
        },
        consumes: ['payload'],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
        },
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
      },
    },
    execute: async (facts, scope) => {
      if (scope.signal.aborted) {
        return localErrorAnswer<Op>({
          body: abortReasonMessage(scope.signal.reason),
          source: 'local',
          status: 503,
        });
      }

      const { identity, account } = await readChatGPTActiveAccount(
        scope.services.repo.upstreams,
        facts.upstream,
      );

      if (account.state !== 'active') {
        return localErrorAnswer<Op>(chatgptUnavailableError(`ChatGPT upstream is ${account.state}`));
      }

      const initial = await acquireTokenOrLocalError(facts.upstream, account.chatgptAccountId, scope, {
        preloadedAccount: account,
      });
      if (!initial.ok) {
        return localErrorAnswer<Op>(initial.error);
      }

      // An account whose plan is unknown falls back to a fail-open sentinel:
      // the image gate only withholds images from an explicitly `free` plan.
      const effectivePlan: ChatGPTPlanObservation = chatgptPlanObservation(initial.entry)
        ?? (identity.planType === null ? { planType: '' } : { planType: identity.planType });
      if (requireImagePlan && !chatgptPlanSupportsImages(effectivePlan.planType)) {
        return localErrorAnswer<Op>(chatgptImageUnavailableError());
      }

      const prepared = options.prepare(facts, account.openaiDeviceId);
      const { payload: _consumedPayload, ...forward } = facts;

      const firstCall = scope.next({
        ...forward,
        'http.url': prepared.url,
        'http.method': prepared.method,
        'http.headers': withChatGPTAuthHeaders(
          prepared.headers,
          initial.entry.token,
          account.chatgptAccountId,
        ),
        'http.body': prepared.body,
      });
      const firstBack = await firstCall;

      if (!isUpstream401<Op>(firstBack)) {
        return finalize(firstBack, prepared, scope);
      }

      const firstError = parseChatGPT401Body(firstBack.outcome.error.body);
      if (account.refresh_token === null) {
        // Access-only credentials cannot be re-minted; preserve the upstream
        // 401 verbatim while recording terminal state in the background.
        const upstreamId = facts.upstream.id;
        const accountId = account.chatgptAccountId;
        scope.detach(async workerScope => {
          await persistChatGPTTerminalState(
            workerScope.services.repo.upstreams,
            upstreamId,
            accountId,
            'session_terminated',
            firstError.message,
            { onMissing: 'throw' },
          );
        });
        return firstBack;
      }

      if (firstError.code === 'token_invalidated') {
        scope.abort(firstCall).discard();
        await persistChatGPTTerminalState(
          scope.services.repo.upstreams,
          facts.upstream.id,
          account.chatgptAccountId,
          'session_terminated',
          firstError.message,
          { onMissing: 'throw' },
        );
        return localErrorAnswer<Op>(chatgptUnavailableError(`ChatGPT session terminated: ${firstError.message}`));
      }

      if (scope.signal.aborted) {
        return firstBack;
      }

      scope.abort(firstCall).discard();

      const refreshed = await acquireTokenOrLocalError(facts.upstream, account.chatgptAccountId, scope, {
        failedAccessToken: initial.entry.token,
        fallbackPlan: effectivePlan,
      });
      if (!refreshed.ok) {
        return localErrorAnswer<Op>(refreshed.error);
      }

      if (requireImagePlan) {
        const refreshedPlan = chatgptPlanObservation(refreshed.entry) ?? effectivePlan;
        if (!chatgptPlanSupportsImages(refreshedPlan.planType)) {
          return localErrorAnswer<Op>(chatgptImageUnavailableError());
        }
      }

      const retryCall = scope.next({
        ...forward,
        'http.url': prepared.url,
        'http.method': prepared.method,
        'http.headers': withChatGPTAuthHeaders(
          prepared.headers,
          refreshed.entry.token,
          account.chatgptAccountId,
        ),
        'http.body': prepared.body,
      });
      const retryBack = await retryCall;

      if (isUpstream401<Op>(retryBack)) {
        const retryError = parseChatGPT401Body(retryBack.outcome.error.body);
        if (retryError.code === 'token_invalidated') {
          scope.abort(retryCall).discard();
          await persistChatGPTTerminalState(
            scope.services.repo.upstreams,
            facts.upstream.id,
            account.chatgptAccountId,
            'session_terminated',
            retryError.message,
            { onMissing: 'throw' },
          );
          return localErrorAnswer<Op>(chatgptUnavailableError(`ChatGPT session terminated: ${retryError.message}`));
        }
      }

      return finalize(retryBack, prepared, scope);
    },
  });
};

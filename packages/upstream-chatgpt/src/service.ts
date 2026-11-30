import {
  ChatGPTAccessOnlyCredentialError,
  chatgptPlanObservation,
  createChatGPTInFlightEnsures,
  ensureChatGPTAccessTokenManaged,
  invalidateChatGPTAccessToken,
  isChatGPTAccessTokenUsable,
  mintChatGPTAccessToken,
  type ChatGPTAccessTokenLogger,
  type ChatGPTInFlightEnsureMap,
  type ChatGPTPlanObservation,
} from './access-token.ts';
import {
  ChatGPTOAuthRequestError,
  ChatGPTOAuthSessionTerminatedError,
  ChatGPTOAuthTransientError,
} from './auth/oauth.ts';
import { assertChatGPTUpstreamConfig } from './config.ts';
import { chatgptPlanSupportsImages } from './models.ts';
import type { ChatGPTAuthFact } from './pipelines/common/facts.ts';
import { formatError, localFailure, type ChatGPTAccessError, type ChatGPTAuthFailure } from './pipelines/common/lib/error.ts';
import { putChatGPTQuota } from './quota.ts';
import {
  persistChatGPTRefreshTokenRotation,
  persistChatGPTTerminalState,
  readChatGPTUpstreamState,
  type ChatGPTAccessTokenEntry,
  type ChatGPTQuotaSnapshot,
} from './state.ts';
import type { Fetcher } from '@floway-dev/http';
import { secret, type Secret } from '@floway-dev/pipeline';
import {
  getUpstreamRuntimeRepo,
  httpDialError,
  type UpstreamRuntimeRepo,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface ChatGPTAuthorizeOptions {
  readonly images: boolean;
  readonly signal: AbortSignal;
  readonly log: ChatGPTAccessTokenLogger;
  readonly onOrphanedPersistence?: ((persistence: Promise<void>) => void) | undefined;
}

export type ChatGPTAuthorizeResult =
  | { readonly ok: true; readonly value: ChatGPTAuthFact }
  | { readonly ok: false; readonly failure: ChatGPTAuthFailure };

export type ChatGPTUnauthorizedDecision =
  | { readonly kind: 'access-only'; persist(): Promise<void> }
  | { readonly kind: 'terminated'; readonly error: ChatGPTAccessError; persist(): Promise<void> }
  | { readonly kind: 'renewable'; refresh(fetcher: Fetcher, options: ChatGPTAuthorizeOptions): Promise<ChatGPTAuthorizeResult> };

export interface ChatGPTService {
  authorize(upstream: UpstreamSnapshot, fetcher: Fetcher, options: ChatGPTAuthorizeOptions): Promise<ChatGPTAuthorizeResult>;
  classifyUnauthorized(
    upstream: UpstreamSnapshot,
    bearer: Secret<string>,
    error: { code: string | null; message: string },
  ): ChatGPTUnauthorizedDecision;
  observeQuota(upstream: UpstreamSnapshot, snapshot: ChatGPTQuotaSnapshot): Promise<void>;
}

interface IssuedTokenState {
  readonly entry: ChatGPTAccessTokenEntry;
  readonly renewable: boolean;
  readonly accountId: string | null;
  readonly priorPlan: ChatGPTPlanObservation | null;
}

const IMAGE_TOOLS_UNAVAILABLE: ChatGPTAccessError = {
  status: 403,
  type: 'image_tools_unavailable',
  message: 'ChatGPT Free accounts do not provide Codex image tools.',
};

const accountIdentity = ({ kind, config }: UpstreamSnapshot) => {
  if (kind !== 'chatgpt') throw new TypeError(`Expected upstream kind 'chatgpt', got ${kind}`);
  assertChatGPTUpstreamConfig(config);
  return config.accounts[0];
};

const unavailable = (message: string): ChatGPTAccessError => ({
  status: 503,
  type: 'chatgpt_upstream_unavailable',
  message,
});

const cancelledFailure = (signal: AbortSignal): ChatGPTAuthorizeResult => ({
  ok: false,
  failure: { http: null, outcome: httpDialError({ kind: 'abort', cause: signal.reason }, formatError) },
});

const mergeRetryPlan = (
  entry: ChatGPTAccessTokenEntry,
  prior: ChatGPTPlanObservation | null | undefined,
): ChatGPTAccessTokenEntry => entry.planType !== undefined || prior == null ? entry : {
  ...entry,
  planType: prior.planType,
  ...(prior.observedAt === undefined ? {} : { planObservedAt: prior.observedAt }),
};

export const createChatGPTService = (
  resolveRepo: () => UpstreamRuntimeRepo = getUpstreamRuntimeRepo,
  inFlight: ChatGPTInFlightEnsureMap = createChatGPTInFlightEnsures(),
): ChatGPTService => {
  const issuedTokens = new WeakMap<Secret<string>, IssuedTokenState>();

  const persistTerminal = (
    upstreamId: string,
    accountId: string | null,
    state: 'session_terminated' | 'refresh_failed',
    message: string,
  ): Promise<void> => persistChatGPTTerminalState(upstreamId, accountId, state, message, { onMissing: 'throw', repo: resolveRepo });

  const issue = async (
    upstream: UpstreamSnapshot,
    fetcher: Fetcher,
    options: ChatGPTAuthorizeOptions,
    failed?: ChatGPTAccessTokenEntry,
    priorPlan: ChatGPTPlanObservation | null = null,
  ): Promise<ChatGPTAuthorizeResult> => {
    const { images, signal, log, onOrphanedPersistence } = options;
    if (signal.aborted) return cancelledFailure(signal);

    const { chatgptAccountId: accountId, planType } = accountIdentity(upstream);
    const fresh = await resolveRepo().upstreams.getById(upstream.id);
    if (!fresh) throw new Error(`ChatGPT upstream ${upstream.id} disappeared mid-request`);
    const account = readChatGPTUpstreamState(fresh.state).accounts.find(value => value.chatgptAccountId === accountId);
    if (!account) throw new Error(`ChatGPT upstream ${upstream.id} state has no credential for account ${accountId}`);
    if (account.state !== 'active') return { ok: false, failure: localFailure(unavailable(`ChatGPT upstream is ${account.state}`)) };

    const mint = (token: string, mintSignal: AbortSignal | undefined, markPersisting: () => void) => mintChatGPTAccessToken(
      token,
      fetcher,
      rotated => {
        markPersisting();
        return persistChatGPTRefreshTokenRotation(upstream.id, accountId, rotated, { onMissing: 'throw', repo: resolveRepo });
      },
      mintSignal,
    );

    const renewable = account.refresh_token !== null;
    let access: ChatGPTAccessTokenEntry;
    if (failed === undefined && account.accessToken !== null && isChatGPTAccessTokenUsable(account.accessToken, renewable)) {
      access = account.accessToken;
    } else {
      try {
        const retained = failed === undefined
          ? null
          : await invalidateChatGPTAccessToken(upstream.id, accountId, failed.token, { repo: resolveRepo, log });
        access = retained ?? await ensureChatGPTAccessTokenManaged(
          upstream.id,
          accountId,
          async (token, mintSignal, markPersisting) => mergeRetryPlan(await mint(token, mintSignal, markPersisting), priorPlan),
          failed !== undefined,
          { repo: resolveRepo, signal, log, inFlight, onOrphanedPersistence },
        );
      } catch (error) {
        if (error instanceof ChatGPTOAuthRequestError) {
          return { ok: false, failure: { http: null, outcome: httpDialError(error.httpError, formatError) } };
        }
        if (error instanceof ChatGPTOAuthTransientError) {
          return {
            ok: false,
            failure: { http: null, outcome: { kind: 'error', source: 'upstream', error: formatError(error.status, error.message) } },
          };
        }
        if (error instanceof ChatGPTOAuthSessionTerminatedError) {
          await persistTerminal(upstream.id, accountId, 'refresh_failed', error.upstreamMessage);
          return { ok: false, failure: localFailure(unavailable(`ChatGPT refresh failed: ${error.upstreamMessage}`)) };
        }
        if (error instanceof ChatGPTAccessOnlyCredentialError) {
          return { ok: false, failure: localFailure(unavailable(error.message)) };
        }
        throw error;
      }
    }

    if (signal.aborted) return cancelledFailure(signal);

    const plan = chatgptPlanObservation(access) ?? priorPlan ?? (planType === null ? null : { planType });
    if (images && plan !== null && !chatgptPlanSupportsImages(plan.planType)) {
      return { ok: false, failure: localFailure(IMAGE_TOOLS_UNAVAILABLE) };
    }

    const bearer = secret(access.token).map(token => `Bearer ${token}`);
    issuedTokens.set(bearer, {
      entry: access,
      renewable,
      accountId,
      priorPlan: images ? plan : chatgptPlanObservation(access),
    });
    return {
      ok: true,
      value: {
        bearer,
        accountId,
        installationId: account.openaiDeviceId,
      },
    };
  };

  return {
    authorize: (upstream, fetcher, options) => issue(upstream, fetcher, options),
    classifyUnauthorized(upstream, bearer, { code, message }) {
      const issued = issuedTokens.get(bearer);
      if (issued === undefined) {
        throw new TypeError(`Unrecognized ChatGPT authorization token for upstream ${upstream.id}`);
      }
      const persist = () => persistTerminal(upstream.id, issued.accountId, 'session_terminated', message);
      if (!issued.renewable) return { kind: 'access-only', persist };
      // https://github.com/openai/codex/blob/87b808bb570f01f4b6fc8485c5459052fac0e320/codex-rs/login/src/auth/manager.rs
      if (code === 'token_invalidated') {
        return { kind: 'terminated', error: unavailable(`ChatGPT session terminated: ${message}`), persist };
      }
      return {
        kind: 'renewable',
        refresh: (fetcher, options) => issue(upstream, fetcher, options, issued.entry, issued.priorPlan),
      };
    },
    observeQuota: (upstream, snapshot) => putChatGPTQuota(upstream.id, accountIdentity(upstream).chatgptAccountId, snapshot, resolveRepo),
  };
};

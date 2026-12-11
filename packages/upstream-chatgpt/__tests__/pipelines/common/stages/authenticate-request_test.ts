import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ChatGPTActiveAccount } from '../../../../src/pipelines/common/lib/codex-request.ts';
import { chatgptAuthenticateRequestStage } from '../../../../src/pipelines/common/stages/authenticate-request.ts';
import { chatgptCheckImagePlanStage } from '../../../../src/pipelines/common/stages/check-image-plan.ts';
import { chatgptAccountSpace } from '../../../../src/pipelines/space.ts';
import type {
  ChatGPTAccessTokenEntry,
  ChatGPTAccountCredential,
  ChatGPTUpstreamState,
} from '../../../../src/state.ts';
import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from '../../../upstream-state-repo.ts';
import {
  compose,
  defineTerminal,
  err,
  getHeader,
  isSecret,
  ok,
  required,
  unwrapSecret,
  type HttpHeaders,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  runPipeline,
  stubUpstreamServices,
  testFetcher,
} from '@floway-dev/test-utils';
import {
  OAuthRefreshTimeoutError,
  protocolOpSpaces,
  toUpstreamSnapshot,
  OPERATION_RESPONSE,
  upstreamSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type ProtocolOperationError,
  type ProtocolResponse,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
} from '@floway-dev/upstream';

const upstreamId = 'up_chatgpt_auth';
const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;

const baseIdentity = {
  email: 'a@b.com',
  chatgptAccountId: 'acc',
  chatgptUserId: 'usr',
  planType: 'plus',
} as const;

const activeAccount: ChatGPTAccountCredential = {
  chatgptAccountId: 'acc',
  refresh_token: 'rt_v1',
  state: 'active',
  state_updated_at: '2026-01-01T00:00:00Z',
  openaiDeviceId: '11111111-2222-4333-8444-555555555555',
  accessToken: { token: 'at_cached', expiresAt: farFutureMs, refreshedAt: '2026-01-01T00:00:00Z' },
  quotaSnapshot: null,
};

const makeRecord = (
  state: ChatGPTUpstreamState,
  accountId: string | null = 'acc',
): UpstreamRecord & { version: number } => ({
  id: upstreamId,
  kind: 'chatgpt',
  name: 'ChatGPT Auth Test',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { accounts: [{ ...baseIdentity, chatgptAccountId: accountId }] },
  state,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

const idToken = (planType = 'plus'): string => [
  Buffer.from('{}').toString('base64url'),
  Buffer.from(JSON.stringify({
    email: 'a@b.com',
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acc',
      chatgpt_user_id: 'usr',
      chatgpt_plan_type: planType,
    },
  })).toString('base64url'),
  Buffer.from('signature').toString('base64url'),
].join('.');

type AuthNext<Op extends 'alphaSearch' | 'openaiImagesGenerations'> = (
  req: { readonly 'outbound.http.headers': HttpHeaders },
  scope: StageScope<unknown>,
) => Promise<{
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  response: Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>;
}>;

const makeAuthPipeline = (next: AuthNext<'alphaSearch'>) =>
  compose({
    name: 'test:chatgpt-authenticate-request',
    spaces: [upstreamSpace, protocolOpSpaces.alphaSearch, chatgptAccountSpace],
    request: {
      upstream: required,
      'outbound.http.headers': required,
      'chatgpt.account': required,
    },
    response: OPERATION_RESPONSE,
    stages: [
      chatgptAuthenticateRequestStage,
      defineTerminal({
        name: 'test:next',
        request: { 'outbound.http.headers': required<HttpHeaders>() },
        response: {
          'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
          response: required<Result<ProtocolResponse<'alphaSearch'>, ProtocolOperationError<'alphaSearch'>>>(),
        },
        execute: async (req, scope) => await next(req, scope),
      }),
    ],
  });

const makeImageAuthPipeline = (next: AuthNext<'openaiImagesGenerations'>) =>
  compose({
    name: 'test:chatgpt-authenticate-image-request',
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesGenerations, chatgptAccountSpace],
    request: {
      upstream: required,
      'outbound.http.headers': required,
      'chatgpt.account': required,
    },
    response: OPERATION_RESPONSE,
    stages: [
      chatgptAuthenticateRequestStage,
      chatgptCheckImagePlanStage,
      defineTerminal({
        name: 'test:next-image',
        request: { 'outbound.http.headers': required<HttpHeaders>() },
        response: {
          'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
          response: required<Result<ProtocolResponse<'openaiImagesGenerations'>, ProtocolOperationError<'openaiImagesGenerations'>>>(),
        },
        execute: async (req, scope) => await next(req, scope),
      }),
    ],
  });

let currentRecord: UpstreamRecord & { version: number };
let repoStub: UpstreamStateRepoStub;
let runtimeRepo: UpstreamRuntimeRepo;

const seedAccount = (
  overrides: Partial<ChatGPTAccountCredential> = {},
  accountId: string | null = 'acc',
): ChatGPTActiveAccount => {
  const account: ChatGPTAccountCredential = { ...activeAccount, chatgptAccountId: accountId, ...overrides };
  currentRecord = makeRecord({ accounts: [account] }, accountId);
  return {
    identity: { ...baseIdentity, chatgptAccountId: accountId },
    account,
  };
};

const currentState = (): ChatGPTUpstreamState => currentRecord.state as ChatGPTUpstreamState;

const servicesWithFetcher = (overrides: Partial<UpstreamServices> = {}): UpstreamServices =>
  stubUpstreamServices({
    http: { fetcher: () => testFetcher },
    repo: runtimeRepo,
    ...overrides,
  });

beforeEach(() => {
  seedAccount();
  repoStub = createUpstreamStateRepoStub(() => currentRecord, state => {
    currentRecord = { ...currentRecord, state: state as ChatGPTUpstreamState };
  });
  runtimeRepo = { recordUpstreamMetric: async () => {}, upstreams: repoStub };
});

afterEach(() => vi.restoreAllMocks());

describe('chatgptAuthenticateRequestStage', () => {
  test('uses preloaded account with zero extra DB reads, wraps Authorization in Secret, and handles chatgpt-account-id', async () => {
    const active = seedAccount();
    let seenHeaders: HttpHeaders = [];

    const result = await runPipeline(
      makeAuthPipeline(async childReq => {
        seenHeaders = childReq['outbound.http.headers'];
        return {
          'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] as HttpHeaders }),
          response: ok({ kind: 'text' as const, text: 'done' }),
        };
      }),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [['content-type', 'application/json']],
        'chatgpt.account': active,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(repoStub.getById).not.toHaveBeenCalled();
    const authHeader = seenHeaders.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
    expect(authHeader).toBeDefined();
    expect(isSecret(authHeader)).toBe(true);
    expect(unwrapSecret(authHeader!)).toBe('Bearer at_cached');
    expect(getHeader(seenHeaders, 'chatgpt-account-id')).toBe('acc');
    expect(result.response.response).toEqual(ok({ kind: 'text' as const, text: 'done' }));

    const nullAccount = seedAccount({}, null);
    let seenNullHeaders: HttpHeaders = [];
    await runPipeline(
      makeAuthPipeline(async childReq => {
        seenNullHeaders = childReq['outbound.http.headers'];
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({ kind: 'text' as const, text: 'done' }),
        };
      }),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': nullAccount,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );
    expect(getHeader(seenNullHeaders, 'chatgpt-account-id')).toBeUndefined();
  });

  test('401 on cached token cancels prior child call, refreshes token, and retries once', async () => {
    const active = seedAccount();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_refreshed',
      refresh_token: 'rt_v2',
      id_token: idToken(),
      expires_in: 3600,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const observedBearers: string[] = [];
    const childSignals: AbortSignal[] = [];

    const result = await runPipeline(
      makeAuthPipeline(async (childReq, childScope) => {
        const auth = childReq['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        expect(isSecret(auth)).toBe(true);
        observedBearers.push(unwrapSecret(auth!));
        childSignals.push(childScope.signal);

        if (observedBearers.length === 1) {
          return {
            'outbound.http.head': ok({ status: 401, headers: [['content-type', 'application/json']] as HttpHeaders }),
            response: err({
              kind: 'protocol' as const,
              error: { error: { code: 'expired_token', message: 'expired' } },
            }),
          };
        }

        expect(childSignals[0]!.aborted).toBe(true);
        return {
          'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] as HttpHeaders }),
          response: ok({ kind: 'text' as const, text: 'retried' }),
        };
      }),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': active,
      },
      servicesWithFetcher(),
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_refreshed']);
    expect(result.response.response).toEqual(ok({ kind: 'text' as const, text: 'retried' }));
    expect(currentState().accounts[0].refresh_token).toBe('rt_v2');
    expect(currentState().accounts[0].accessToken?.token).toBe('at_refreshed');
  });

  test('OAuth /token 429 + Retry-After converts to failover-eligible raw OperationError without dialStartedAt', async () => {
    const active = seedAccount({ accessToken: null });
    const raw429Body = { error: { code: 'rate_limit_exceeded', message: 'Slow down' } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(raw429Body), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '75' },
    }));

    const nextSpy = vi.fn();
    const result = await runPipeline(
      makeAuthPipeline(nextSpy),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': active,
      },
      servicesWithFetcher(),
    );

    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(result.response['outbound.http.head'].ok).toBe(true);
    if (result.response['outbound.http.head'].ok) {
      expect(result.response['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(result.response['outbound.http.head'].value.headers, 'retry-after')).toBe('75');
    }
    expect(result.response.response).toEqual(err({
      kind: 'raw',
      body: { kind: 'json', value: raw429Body },
    }));
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('caller abort during OAuth token refresh returns value-based aborted outcome', async () => {
    const active = seedAccount({ accessToken: null });
    const controller = new AbortController();
    const abortReason = new DOMException('cancelled', 'AbortError');
    let releaseFetch: ((response: Response) => void) | undefined;
    let resolvedWhileRefreshInFlight = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      controller.abort(abortReason);
      return await new Promise<Response>(resolve => {
        releaseFetch = resolve;
      });
    });

    const result = await runPipeline(
      makeAuthPipeline(vi.fn()),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': active,
      },
      servicesWithFetcher(),
      {
        signal: controller.signal,
        onResponse: res => {
          resolvedWhileRefreshInFlight = releaseFetch !== undefined;
          expect(res['outbound.http.head']).toEqual(err({ kind: 'aborted', reason: abortReason }));
          expect(res.response).toEqual(err({ kind: 'aborted', reason: abortReason }));
          releaseFetch?.(new Response(JSON.stringify({
            access_token: 'at_bg_completed',
            refresh_token: 'rt_v2',
            id_token: idToken(),
            expires_in: 3600,
          }), { status: 200, headers: { 'content-type': 'application/json' } }));
        },
      },
    );

    expect(resolvedWhileRefreshInFlight).toBe(true);
    expect(result.response['outbound.http.head']).toEqual(err({ kind: 'aborted', reason: abortReason }));
    expect(result.response.response).toEqual(err({ kind: 'aborted', reason: abortReason }));
    expect(result.background.every(entry => entry.status === 'fulfilled')).toBe(true);
  });

  test('OAuth refresh timeout returns failover-eligible transport OperationError without dialStartedAt', async () => {
    const active = seedAccount({ accessToken: null });
    const timeoutErr = new OAuthRefreshTimeoutError(15_000);

    const result = await runPipeline(
      makeAuthPipeline(vi.fn()),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': active,
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw timeoutErr; },
        },
        repo: runtimeRepo,
      }),
    );

    expect(result.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(result.response['outbound.http.head']).toEqual(err({ kind: 'transport', error: timeoutErr }));
    expect(result.response.response).toEqual(err({ kind: 'transport', error: timeoutErr }));
  });

  test.each([
    [
      'protocol object error',
      { kind: 'protocol' as const, error: { error: { code: 'token_invalidated', message: 'session ended' } } },
      /session ended/,
    ],
    [
      'raw top-level string error (Q14)',
      { kind: 'raw' as const, body: { kind: 'json' as const, value: { error: 'token_invalidated' } } },
      /token_invalidated/,
    ],
  ])('401 token_invalidated (%s) cancels prior child call, persists session_terminated, and returns 503', async (_label, errorBody, msgPattern) => {
    const active = seedAccount();
    let childSignal!: AbortSignal;
    const result = await runPipeline(
      makeAuthPipeline(async (_childReq, childScope) => {
        childSignal = childScope.signal;
        return {
          'outbound.http.head': ok({ status: 401, headers: [['content-type', 'application/json']] as HttpHeaders }),
          response: err(errorBody),
        };
      }),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': active,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(childSignal.aborted).toBe(true);
    expect(result.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(result.response['outbound.http.head']).toEqual(ok({ status: 503, headers: [] }));
    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok) {
      expect(result.response.response.error.kind).toBe('protocol');
    }
    expect(currentState().accounts[0].state).toBe('session_terminated');
    expect(currentState().accounts[0].state_message).toMatch(msgPattern);
  });

  test('access-only 401 preserves upstream 401 verbatim even if terminal persist fails', async () => {
    const active = seedAccount({
      refresh_token: null,
      accessToken: { token: 'at_only', expiresAt: null, refreshedAt: 'now' },
    });
    repoStub.saveState.mockRejectedValueOnce(new Error('state write failed'));

    const upstreamBody = { error: { code: 'token_invalidated', message: 're-import required' } };
    const result = await runPipeline(
      makeAuthPipeline(async () => ({
        'outbound.http.head': ok({ status: 401, headers: [['x-upstream-marker', 'kept']] as HttpHeaders }),
        response: err({ kind: 'protocol' as const, error: upstreamBody }),
      })),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': active,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(result.response['outbound.http.head'].ok).toBe(true);
    if (result.response['outbound.http.head'].ok) {
      expect(result.response['outbound.http.head'].value.status).toBe(401);
      expect(getHeader(result.response['outbound.http.head'].value.headers, 'x-upstream-marker')).toBe('kept');
    }
    expect(result.response.response).toEqual(err({ kind: 'protocol', error: upstreamBody }));
    expect(repoStub.saveState).toHaveBeenCalledTimes(1);
  });

  test('401 retry forces refresh when sibling retained token is near expiry (Q15)', async () => {
    const active = seedAccount();
    const nearExpirySibling: ChatGPTAccessTokenEntry = {
      token: 'at_sibling_stale',
      expiresAt: Date.now() + 30_000,
      refreshedAt: new Date(Date.now() - 60_000).toISOString(),
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_forced_fresh',
      refresh_token: 'rt_v3',
      id_token: idToken(),
      expires_in: 3600,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const observedBearers: string[] = [];
    const result = await runPipeline(
      makeAuthPipeline(async childReq => {
        const auth = childReq['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        observedBearers.push(unwrapSecret(auth!));
        if (observedBearers.length === 1) {
          seedAccount({ refresh_token: 'rt_sibling', accessToken: nearExpirySibling });
          return {
            'outbound.http.head': ok({ status: 401, headers: [['content-type', 'application/json']] as HttpHeaders }),
            response: err({
              kind: 'protocol' as const,
              error: { error: { code: 'expired_token', message: 'expired' } },
            }),
          };
        }
        return {
          'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] as HttpHeaders }),
          response: ok({ kind: 'text' as const, text: 'forced' }),
        };
      }),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': active,
      },
      servicesWithFetcher(),
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_forced_fresh']);
    expect(result.response.response).toEqual(ok({ kind: 'text' as const, text: 'forced' }));
  });

  test('image 401 retry retains usable sibling Free-plan winner and rejects with 403 before a second upstream call', async () => {
    const active = seedAccount({
      accessToken: { token: 'at_failed', expiresAt: farFutureMs, refreshedAt: '2026-08-10T00:00:01.000Z', planType: 'plus' },
    });
    const winner: ChatGPTAccessTokenEntry = {
      token: 'at_winner',
      expiresAt: farFutureMs,
      refreshedAt: '2026-08-10T00:00:02.000Z',
      planType: 'free',
      planObservedAt: '2026-08-10T00:00:02.000Z',
    };

    const nextSpy = vi.fn(async () => {
      seedAccount({ refresh_token: 'rt_winner', accessToken: winner });
      return {
        'outbound.http.head': ok({ status: 401, headers: [['content-type', 'application/json']] as HttpHeaders }),
        response: err({
          kind: 'protocol' as const,
          error: { error: { code: 'expired_token', message: 'expired' } },
        }),
      };
    });

    const result = await runPipeline(
      makeImageAuthPipeline(nextSpy),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': active,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(result.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(result.response['outbound.http.head']).toEqual(ok({ status: 403, headers: [] }));
    expect(result.response.response).toEqual(err({
      kind: 'protocol',
      error: {
        error: {
          type: 'image_tools_unavailable',
          message: 'ChatGPT Free accounts do not provide Codex image tools.',
        },
      },
    }));
    expect(currentState().accounts[0].accessToken).toEqual(winner);
  });

  test('401 after an initial fresh mint still checks usable sibling retained token and retries once', async () => {
    const active = seedAccount({ accessToken: null });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_cold_mint',
      refresh_token: 'rt_v2',
      id_token: idToken(),
      expires_in: 3600,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const siblingWinner: ChatGPTAccessTokenEntry = {
      token: 'at_sibling_winner',
      expiresAt: farFutureMs,
      refreshedAt: '2026-08-10T00:00:05.000Z',
    };
    const observedBearers: string[] = [];

    const result = await runPipeline(
      makeAuthPipeline(async childReq => {
        const auth = childReq['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        observedBearers.push(unwrapSecret(auth!));
        if (observedBearers.length === 1) {
          seedAccount({ refresh_token: 'rt_sibling', accessToken: siblingWinner });
          return {
            'outbound.http.head': ok({ status: 401, headers: [['content-type', 'application/json']] as HttpHeaders }),
            response: err({
              kind: 'protocol' as const,
              error: { error: { code: 'expired_token', message: 'expired' } },
            }),
          };
        }
        return {
          'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] as HttpHeaders }),
          response: ok({ kind: 'text' as const, text: 'recovered' }),
        };
      }),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'chatgpt.account': active,
      },
      servicesWithFetcher(),
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(observedBearers).toEqual(['Bearer at_cold_mint', 'Bearer at_sibling_winner']);
    expect(result.response.response).toEqual(ok({ kind: 'text' as const, text: 'recovered' }));
    expect(currentState().accounts[0].accessToken).toEqual(siblingWinner);
  });
});

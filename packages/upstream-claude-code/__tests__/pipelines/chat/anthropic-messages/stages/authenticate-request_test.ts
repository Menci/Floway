import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { claudeCodeAuthenticateRequestStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/authenticate-request.ts';
import { claudeCodeSpace } from '../../../../../src/pipelines/space.ts';
import type {
  ClaudeCodeAccessTokenEntry,
  ClaudeCodeAccountCredential,
  ClaudeCodeUpstreamState,
} from '../../../../../src/state.ts';
import {
  carryResources,
  createStream,
  err,
  getHeader,
  isSecret,
  ok,
  optional,
  required,
  unwrapSecret,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import {
  runStepStageContract,
  stubUpstreamServices,
  testFetcher,
} from '@floway-dev/test-utils';
import {
  OAuthRefreshTimeoutError,
  toUpstreamSnapshot,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_auth';

const freshAccessToken: ClaudeCodeAccessTokenEntry = {
  token: 'at_cached',
  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  refreshedAt: new Date(Date.now() - 60_000).toISOString(),
};

const activeAccount: ClaudeCodeAccountCredential = {
  accountUuid: 'acc-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: freshAccessToken,
  quotaSnapshot: null,
  usageProbeSnapshot: null,
};

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord & { version: number } => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'CC Auth',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { accounts: [{ email: 'a@b.com', accountUuid: 'acc-1', organizationUuid: null, subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' }] },
  state,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

const requestSpec = {
  upstream: required,
  'outbound.http.headers': required,
  'claudeCode.account': required,
} as const;

const childRequestSpec = {
  upstream: required,
  'outbound.http.headers': required,
} as const;

const responseSpec = {
  response: required,
  'outbound.http.head': required,
  'outbound.http.dialStartedAt': optional,
} as const;

const childResponseSpec = {
  response: required,
  'outbound.http.head': required,
} as const;

let currentRecord: UpstreamRecord & { version: number };
let getByIdSpy: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['upstreams']['getById']>>;
let saveStateSpy: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['upstreams']['saveState']>>;
let runtimeRepo: UpstreamRuntimeRepo;

const currentState = (): ClaudeCodeUpstreamState => currentRecord.state as ClaudeCodeUpstreamState;

const seedAccount = (overrides: Partial<ClaudeCodeAccountCredential> = {}): ClaudeCodeAccountCredential => {
  const account = { ...activeAccount, ...overrides } as ClaudeCodeAccountCredential;
  currentRecord = makeRecord({ accounts: [account] });
  return account;
};

beforeEach(() => {
  seedAccount();
  getByIdSpy = vi.fn(async () => ({ ...currentRecord }));
  saveStateSpy = vi.fn(async (_id, mutate) => {
    currentRecord = { ...currentRecord, state: mutate(currentRecord.state, currentRecord.version) };
  });
  runtimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: getByIdSpy,
      saveState: saveStateSpy,
    },
  };
});

afterEach(() => vi.restoreAllMocks());

describe('claudeCodeAuthenticateRequestStage', () => {
  test('uses preloaded account with zero extra DB reads, attaches sealed Secret bearer, and consumes account carrier', async () => {
    let observedAuth: HttpHeaders[number][1] | undefined;
    let observedHeaders: HttpHeaders = [];

    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeAuthenticateRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [['content-type', 'application/json']],
        'claudeCode.account': currentState().accounts[0],
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async (childReq, childScope) => {
        observedHeaders = childReq['outbound.http.headers'];
        observedAuth = observedHeaders.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        const emptyStream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(
          childScope,
          () => (async function* () {})(),
        );
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(emptyStream), emptyStream),
        };
      },
    });

    expect(getByIdSpy).not.toHaveBeenCalled();
    expect(getHeader(observedHeaders, 'content-type')).toBe('application/json');
    expect(observedAuth).toBeDefined();
    expect(isSecret(observedAuth)).toBe(true);
    expect(unwrapSecret(observedAuth!)).toBe('Bearer at_cached');
    expect(result.response.response.ok).toBe(true);
  });

  test('OAuth cached-token 401 cancels prior child call, invalidates, refreshes, and retries once', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_new',
      refresh_token: 'rt_v2',
      expires_in: 600,
      scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const observedBearers: string[] = [];
    const childSignals: AbortSignal[] = [];

    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeAuthenticateRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [['content-type', 'application/json']],
        'claudeCode.account': currentState().accounts[0],
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: async (childReq, childScope) => {
        const auth = childReq['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        expect(isSecret(auth)).toBe(true);
        observedBearers.push(unwrapSecret(auth!));
        childSignals.push(childScope.signal);

        if (observedBearers.length === 1) {
          return {
            'outbound.http.head': ok({ status: 401, headers: [['content-type', 'application/json']] as HttpHeaders }),
            response: err({
              kind: 'protocol' as const,
              error: {
                type: 'error' as const,
                error: { type: 'authentication_error', message: 'expired' },
              },
            }),
          };
        }

        expect(childSignals[0]!.aborted).toBe(true);
        const emptyStream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(
          childScope,
          () => (async function* () {})(),
        );
        return {
          'outbound.http.head': ok({ status: 200, headers: [['content-type', 'text/event-stream']] as HttpHeaders }),
          response: carryResources(ok(emptyStream), emptyStream),
        };
      },
    });

    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_new']);
    expect(result.response.response.ok).toBe(true);
    expect(result.response['outbound.http.head'].ok).toBe(true);
    if (result.response['outbound.http.head'].ok) {
      expect(result.response['outbound.http.head'].value.status).toBe(200);
    }
    expect(currentState().accounts[0].accessToken?.token).toBe('at_new');
    expect(currentState().accounts[0].refreshToken).toBe('rt_v2');
  });

  test('setup-token 401 keeps credential untouched and surfaces upstream 401 verbatim', async () => {
    const account = seedAccount({
      tokenKind: 'setup-token',
      refreshToken: null,
      accessToken: {
        token: 'st_valid',
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        refreshedAt: '2026-01-01T00:00:00Z',
      },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const upstreamBody = {
      type: 'error' as const,
      error: { type: 'authentication_error', message: 'token rejected' },
    };
    const nextSpy = vi.fn(async () => ({
      'outbound.http.head': ok({ status: 401, headers: [['x-req', 'setup-401']] as HttpHeaders }),
      response: err({ kind: 'protocol' as const, error: upstreamBody }),
    }));

    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeAuthenticateRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(saveStateSpy).not.toHaveBeenCalled();
    expect(currentState().accounts[0].state).toBe('active');
    expect(currentState().accounts[0].accessToken?.token).toBe('st_valid');
    expect(result.response['outbound.http.head'].ok).toBe(true);
    if (result.response['outbound.http.head'].ok) {
      expect(result.response['outbound.http.head'].value.status).toBe(401);
      expect(getHeader(result.response['outbound.http.head'].value.headers, 'x-req')).toBe('setup-401');
    }
    expect(result.response.response).toEqual(err({ kind: 'protocol', error: upstreamBody }));
  });

  test('freshly-minted OAuth token 401 surfaces verbatim', async () => {
    const account = seedAccount({ accessToken: null });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_fresh',
      refresh_token: 'rt_v2',
      expires_in: 600,
      scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const nextSpy = vi.fn(async () => ({
      'outbound.http.head': ok({ status: 401, headers: [['x-req', '1']] as HttpHeaders }),
      response: err({
        kind: 'protocol' as const,
        error: {
          type: 'error' as const,
          error: { type: 'authentication_error', message: 'still expired' },
        },
      }),
    }));

    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeAuthenticateRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(result.response['outbound.http.head'].ok).toBe(true);
    if (result.response['outbound.http.head'].ok) {
      expect(result.response['outbound.http.head'].value.status).toBe(401);
    }
    expect(result.response.response.ok).toBe(false);
    expect(currentState().accounts[0].accessToken?.token).toBe('at_fresh');
  });

  test('OAuth /v1/oauth/token 429 + Retry-After returns failover-eligible raw OperationError with dialStartedAt', async () => {
    const account = seedAccount({ accessToken: null });
    const raw429 = { error: 'rate_limit_error', error_description: 'Token endpoint limited' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(raw429), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '55' },
    }));

    const nextSpy = vi.fn();
    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeAuthenticateRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(nextSpy).not.toHaveBeenCalled();
    expect(typeof result.response['outbound.http.dialStartedAt']).toBe('number');
    expect(result.response['outbound.http.head'].ok).toBe(true);
    if (result.response['outbound.http.head'].ok) {
      expect(result.response['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(result.response['outbound.http.head'].value.headers, 'retry-after')).toBe('55');
    }
    expect(result.response.response).toEqual(err({
      kind: 'raw',
      body: { kind: 'json', value: raw429 },
    }));
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('caller abort during OAuth token acquisition returns value-based aborted outcome', async () => {
    const account = seedAccount({ accessToken: null });
    const controller = new AbortController();
    const abortReason = new DOMException('client disconnected', 'AbortError');
    let releaseFetch: ((response: Response) => void) | undefined;
    let resolvedWhileRefreshInFlight = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      controller.abort(abortReason);
      return await new Promise<Response>(resolve => {
        releaseFetch = resolve;
      });
    });

    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeAuthenticateRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      signal: controller.signal,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: vi.fn(),
      onResponse: res => {
        resolvedWhileRefreshInFlight = releaseFetch !== undefined;
        expect(res['outbound.http.head']).toEqual(err({ kind: 'aborted', reason: abortReason }));
        expect(res.response).toEqual(err({ kind: 'aborted', reason: abortReason }));
        releaseFetch?.(new Response(JSON.stringify({
          access_token: 'at_bg_completed',
          refresh_token: 'rt_v2',
          expires_in: 600,
          scope: 'user:inference',
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      },
    });

    expect(resolvedWhileRefreshInFlight).toBe(true);
    expect(result.response['outbound.http.head']).toEqual(err({ kind: 'aborted', reason: abortReason }));
    expect(result.response.response).toEqual(err({ kind: 'aborted', reason: abortReason }));
    expect(result.background.every(entry => entry.status === 'fulfilled')).toBe(true);
  });

  test('OAuth refresh timeout returns failover-eligible transport OperationError with dialStartedAt', async () => {
    const account = seedAccount({ accessToken: null });
    const timeoutErr = new OAuthRefreshTimeoutError(15_000);

    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeAuthenticateRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        'outbound.http.headers': [],
        'claudeCode.account': account,
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw timeoutErr; },
        },
        repo: runtimeRepo,
      }),
      next: vi.fn(),
    });

    expect(typeof result.response['outbound.http.dialStartedAt']).toBe('number');
    expect(result.response['outbound.http.head']).toEqual(err({ kind: 'transport', error: timeoutErr }));
    expect(result.response.response).toEqual(err({ kind: 'transport', error: timeoutErr }));
  });
});

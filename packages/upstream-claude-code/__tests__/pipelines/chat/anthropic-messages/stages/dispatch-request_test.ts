import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import * as mimicry from '../../../../../src/pipelines/chat/anthropic-messages/lib/mimicry.ts';
import {
  ANTHROPIC_MESSAGES_ENDPOINT,
  claudeCodeAnthropicMessagesDispatchRequestStage,
} from '../../../../../src/pipelines/chat/anthropic-messages/stages/dispatch-request.ts';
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
  required,
  unwrapSecret,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  testFetcher,
} from '@floway-dev/test-utils';
import {
  OAuthRefreshTimeoutError,
  toUpstreamSnapshot,
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_dispatch';

const sonnetModel = stubUpstreamModel({
  id: 'claude-sonnet-4-5',
  upstreamModelId: 'claude-sonnet-4-5-20250929',
  endpoints: { anthropicMessages: {} },
  upstreamData: { upstreamModelId: 'claude-sonnet-4-5-20250929' },
});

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
  name: 'CC Dispatch',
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

const defaultPayload: AnthropicMessagesPayload = {
  max_tokens: 16,
  messages: [{ role: 'user', content: 'hi' }],
};

let currentRecord: UpstreamRecord & { version: number };
let getByIdSpy: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['upstreams']['getById']>>;
let saveStateSpy: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['upstreams']['saveState']>>;
let runtimeRepo: UpstreamRuntimeRepo;

const currentState = (): ClaudeCodeUpstreamState => currentRecord.state as ClaudeCodeUpstreamState;

const seedAccount = (overrides: Partial<ClaudeCodeAccountCredential> = {}): void => {
  const account = { ...activeAccount, ...overrides } as ClaudeCodeAccountCredential;
  currentRecord = makeRecord({ accounts: [account] });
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

const space = upstreamOpSpaces.anthropicMessages;

const childRequestSpec = {
  'outbound.http.url': required,
  'outbound.http.method': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
  upstream: required,
  model: required,
  payload: required,
  anthropicBeta: required,
} as const;

const childResponseSpec = {
  response: required,
  'outbound.http.head': required,
} as const;

describe('claudeCodeAnthropicMessagesDispatchRequestStage', () => {
  test('performs strictly 1 DB read on hot path and sends sealed Secret bearer', async () => {
    let observedAuth: HttpHeaders[number][1] | undefined;
    let observedUrl = '';

    const result = await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async (childReq, childScope) => {
        observedUrl = childReq['outbound.http.url'];
        observedAuth = childReq['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        const emptyStream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(
          childScope,
          () => (async function* () {})(),
        );
        return {
          'outbound.http.head': ok({
            status: 200,
            headers: [
              ['anthropic-ratelimit-unified-status', 'allowed'],
              ['anthropic-ratelimit-unified-5h-utilization', '0.25'],
            ] as HttpHeaders,
          }),
          response: carryResources(ok(emptyStream), emptyStream),
        };
      },
    });

    expect(getByIdSpy).toHaveBeenCalledTimes(1);
    expect(observedUrl).toBe(ANTHROPIC_MESSAGES_ENDPOINT);
    expect(observedAuth).toBeDefined();
    expect(isSecret(observedAuth)).toBe(true);
    expect(unwrapSecret(observedAuth!)).toBe('Bearer at_cached');
    expect(result.response.response.ok).toBe(true);
    expect(result.background.length).toBeGreaterThan(0);
    expect(currentState().accounts[0].quotaSnapshot?.modelId).toBe('claude-sonnet-4-5-20250929');
    expect(currentState().accounts[0].quotaSnapshot?.data.status).toBe('allowed');
  });

  test('rejects non-active account with synthetic 503 BEFORE mimicry or token acquisition', async () => {
    seedAccount({ state: 'session_terminated', stateMessage: 'revoked' });
    const mimicrySpy = vi.spyOn(mimicry, 'applyClaudeCodeMimicry');
    const nextSpy = vi.fn();

    const result = await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(mimicrySpy).not.toHaveBeenCalled();
    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(result.response['outbound.http.head']).toEqual(ok({ status: 503, headers: [] }));
    expect(result.response.response).toEqual(err({
      kind: 'protocol',
      error: {
        type: 'error',
        error: {
          type: 'claude_code_upstream_unavailable',
          message: 'Claude Code account is session_terminated: revoked',
        },
      },
    }));
  });

  test('rejects cached quota deadline with synthetic 429 BEFORE mimicry or token acquisition', async () => {
    const resetIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    seedAccount({
      quotaSnapshot: {
        fetchedAt: Date.now(),
        data: {
          status: 'rejected',
          reset: resetIso,
          fallbackAvailable: null,
          fallbackPercentage: null,
          representativeClaim: 'five_hour',
          overage: null,
          fiveHour: null,
          sevenDay: null,
          raw: {},
        },
      },
    });
    const mimicrySpy = vi.spyOn(mimicry, 'applyClaudeCodeMimicry');
    const nextSpy = vi.fn();

    const result = await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(mimicrySpy).not.toHaveBeenCalled();
    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(result.response['outbound.http.head'].ok).toBe(true);
    if (result.response['outbound.http.head'].ok) {
      expect(result.response['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(result.response['outbound.http.head'].value.headers, 'retry-after')).toBeTruthy();
    }
    expect(result.response.response).toEqual(err({
      kind: 'protocol',
      error: {
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: `Claude Code upstream rate-limited until ${resetIso}`,
        },
      },
    }));
  });

  test('OAuth cached-token 401 cancels prior child call, invalidates, refreshes, and retries once with identical prepared body', async () => {
    const mimicrySpy = vi.spyOn(mimicry, 'applyClaudeCodeMimicry');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_new',
      refresh_token: 'rt_v2',
      expires_in: 600,
      scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const observedBearers: string[] = [];
    const observedBodies: unknown[] = [];
    const childSignals: AbortSignal[] = [];

    const result = await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: async (childReq, childScope) => {
        const auth = childReq['outbound.http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        expect(isSecret(auth)).toBe(true);
        observedBearers.push(unwrapSecret(auth!));
        observedBodies.push(childReq['outbound.http.body']);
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

    expect(mimicrySpy).toHaveBeenCalledTimes(1);
    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_new']);
    expect(observedBodies[1]).toBe(observedBodies[0]);
    expect(result.response.response.ok).toBe(true);
    expect(result.response['outbound.http.head'].ok).toBe(true);
    if (result.response['outbound.http.head'].ok) {
      expect(result.response['outbound.http.head'].value.status).toBe(200);
    }
    expect(currentState().accounts[0].accessToken?.token).toBe('at_new');
    expect(currentState().accounts[0].refreshToken).toBe('rt_v2');
  });

  test('setup-token 401 NEVER wipes credential or returns 503 — surfaces upstream 401 verbatim', async () => {
    seedAccount({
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
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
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

  test('freshly-minted OAuth token 401 surfaces verbatim without invalidating or retrying', async () => {
    seedAccount({ accessToken: null });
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
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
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
    seedAccount({ accessToken: null });
    const raw429 = { error: 'rate_limit_error', error_description: 'Token endpoint limited' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(raw429), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '55' },
    }));

    const nextSpy = vi.fn();
    const result = await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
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

  test('caller abort during OAuth token acquisition returns value-based aborted outcome instead of throwing', async () => {
    seedAccount({ accessToken: null });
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
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      signal: controller.signal,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: vi.fn(),
      onResponse: res => {
        resolvedWhileRefreshInFlight = releaseFetch !== undefined;
        expect(res['outbound.http.head']).toEqual(err({ kind: 'aborted', reason: abortReason }));
        expect(res.response).toEqual(err({ kind: 'aborted', reason: abortReason }));
        // Release the detached OAuth flight so waitUntil drains and clears the shared registry.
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
    seedAccount({ accessToken: null });
    const timeoutErr = new OAuthRefreshTimeoutError(15_000);

    const result = await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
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

  test('400 organization disabled and 403 OAuth banned sentinels flip active state via detach; unrelated 400 does not', async () => {
    const disabledBody = {
      type: 'error' as const,
      error: { type: 'invalid_request_error', message: 'This organization has been disabled' },
    };
    const disabledRes = await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        'outbound.http.head': ok({ status: 400, headers: [['content-type', 'application/json']] as HttpHeaders }),
        response: err({ kind: 'protocol' as const, error: disabledBody }),
      }),
    });

    expect(disabledRes.response.response.ok).toBe(false);
    expect(currentState().accounts[0].state).toBe('refresh_failed');
    expect(currentState().accounts[0].stateMessage).toMatch(/organization has been disabled/i);
    expect(currentState().accounts[0].accessToken).toBeNull();

    seedAccount();
    const bannedBody = {
      error: { type: 'permission_error', message: 'OAuth authentication is currently not allowed for this organization' },
    };
    await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        'outbound.http.head': ok({ status: 403, headers: [['content-type', 'application/json']] as HttpHeaders }),
        response: err({ kind: 'raw' as const, body: { kind: 'json' as const, value: bannedBody } }),
      }),
    });

    expect(currentState().accounts[0].state).toBe('refresh_failed');
    expect(currentState().accounts[0].stateMessage).toMatch(/oauth authentication is currently not allowed/i);

    seedAccount();
    saveStateSpy.mockClear();
    await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        'outbound.http.head': ok({ status: 400, headers: [['content-type', 'application/json']] as HttpHeaders }),
        response: err({
          kind: 'protocol' as const,
          error: {
            type: 'error' as const,
            error: { type: 'invalid_request_error', message: 'max_tokens invalid' },
          },
        }),
      }),
    });

    expect(saveStateSpy).not.toHaveBeenCalled();
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('detached quota and sentinel persistence errors are caught and logged via log.warn', async () => {
    saveStateSpy.mockRejectedValueOnce(new Error('D1 quota write conflict'));

    const quotaRes = await runStepStageContract({
      space,
      stage: claudeCodeAnthropicMessagesDispatchRequestStage,
      requestSpec: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
        payload: defaultPayload,
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async (_childReq, childScope) => {
        const emptyStream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(
          childScope,
          () => (async function* () {})(),
        );
        return {
          'outbound.http.head': ok({
            status: 200,
            headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders,
          }),
          response: carryResources(ok(emptyStream), emptyStream),
        };
      },
    });

    expect(quotaRes.background.every(entry => entry.status === 'fulfilled')).toBe(true);
    expect(quotaRes.logs.some(entry => entry.level === 'warn' && entry.message.includes('quota'))).toBe(true);
  });
});

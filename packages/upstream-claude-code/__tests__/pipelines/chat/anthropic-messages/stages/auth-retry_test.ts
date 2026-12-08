import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { claudeCodeAuthAndRetryStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/auth-retry.ts';
import type {
  ClaudeCodeAccessTokenEntry,
  ClaudeCodeAccountCredential,
  ClaudeCodeUpstreamState,
} from '../../../../../src/state.ts';
import { getHeader, isSecret, required, type HttpHeaders } from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import { runStepStageContract, stubUpstreamModel, stubUpstreamServices, testFetcher } from '@floway-dev/test-utils';
import {
  defineUpstreamOpSpace,
  toUpstreamSnapshot,
  UPSTREAM_PIPELINE_RESPONSE,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_auth';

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

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord => ({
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
});

let currentRecord: UpstreamRecord;
let runtimeRepo: UpstreamRuntimeRepo;

const currentState = (): ClaudeCodeUpstreamState => currentRecord.state as ClaudeCodeUpstreamState;

const seedAccount = (overrides: Partial<ClaudeCodeAccountCredential> = {}): void => {
  const account = { ...activeAccount, ...overrides } as ClaudeCodeAccountCredential;
  currentRecord = makeRecord({ accounts: [account] });
};

beforeEach(() => {
  seedAccount();
  runtimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...currentRecord, version: 1 }),
      saveState: async (_id, mutate) => {
        currentRecord = { ...currentRecord, state: mutate(currentRecord.state, 1) };
      },
    },
  };
});

afterEach(() => vi.restoreAllMocks());

const space = defineUpstreamOpSpace<'anthropicMessages'>();

describe('claudeCodeAuthAndRetryStage', () => {
  test('rejects non-active account pre-dial with synthetic 503', async () => {
    seedAccount({ state: 'session_terminated', stateMessage: 'revoked' });
    const nextSpy = vi.fn();

    const result = await runStepStageContract({
      space,
      stage: claudeCodeAuthAndRetryStage,
      requestSpec: { 'http.headers': required, upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response.http).toBeNull();
    expect(result.response.outcome.kind).toBe('error');
    if (result.response.outcome.kind === 'error') {
      expect(result.response.outcome.error.status).toBe(503);
    }
  });

  test('rejects cached five_hour quota deadline pre-dial with synthetic 429 and retry-after', async () => {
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
    const nextSpy = vi.fn();

    const result = await runStepStageContract({
      space,
      stage: claudeCodeAuthAndRetryStage,
      requestSpec: { 'http.headers': required, upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response.http).toBeNull();
    expect(result.response.outcome.kind).toBe('error');
    if (result.response.outcome.kind === 'error') {
      expect(result.response.outcome.error.status).toBe(429);
      expect(getHeader(result.response.outcome.error.headers ?? [], 'retry-after')).toBeTruthy();
    }
  });

  test('401 on cached token discards prior child call, wraps Secret bearer, refreshes, and retries once', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_new',
      refresh_token: 'rt_v2',
      expires_in: 600,
      scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const observedBearers: string[] = [];
    const childSignals: AbortSignal[] = [];

    const result = await runStepStageContract({
      space,
      stage: claudeCodeAuthAndRetryStage,
      requestSpec: { 'http.headers': required, upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ fetcher: () => testFetcher, repo: runtimeRepo }),
      next: async (childReq, childScope) => {
        const auth = childReq['http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        expect(isSecret(auth)).toBe(true);
        observedBearers.push(unwrapSecret(auth!));
        childSignals.push(childScope.signal);

        if (observedBearers.length === 1) {
          return {
            http: { status: 401, statusText: 'Unauthorized', headers: [['content-type', 'application/json']] as HttpHeaders },
            outcome: {
              kind: 'error' as const,
              error: {
                status: 401,
                source: 'upstream' as const,
                body: new TextEncoder().encode(JSON.stringify({ error: { type: 'authentication_error', message: 'expired' } })),
              },
            },
          };
        }

        expect(childSignals[0]!.aborted).toBe(true);
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']] as HttpHeaders },
          outcome: {
            kind: 'error' as const,
            error: { status: 200, source: 'upstream' as const, body: null },
          },
        };
      },
    });

    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_new']);
    expect(result.response.http?.status).toBe(200);
    expect(currentState().accounts[0].accessToken?.token).toBe('at_new');
    expect(currentState().accounts[0].refreshToken).toBe('rt_v2');
  });

  test('OAuth /v1/oauth/token 429 + Retry-After converts to failover-eligible ProtocolError with http: null', async () => {
    seedAccount({ accessToken: null });
    const raw429 = { error: 'rate_limit_error', error_description: 'Token endpoint limited' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(raw429), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '55' },
    }));

    const nextSpy = vi.fn();
    const result = await runStepStageContract({
      space,
      stage: claudeCodeAuthAndRetryStage,
      requestSpec: { 'http.headers': required, upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ fetcher: () => testFetcher, repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response.http).toBeNull();
    expect(result.response.outcome.kind).toBe('error');
    if (result.response.outcome.kind === 'error') {
      const { error } = result.response.outcome;
      expect(error.source).toBe('upstream');
      expect(error.status).toBe(429);
      expect(getHeader(error.headers ?? [], 'retry-after')).toBe('55');
      expect(JSON.parse(new TextDecoder().decode(error.body!))).toEqual(raw429);
    }
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('401 retry where OAuth /v1/oauth/token returns 429 discards prior child call before returning 429', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ error: 'rate_limited' }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '12' },
    }));

    let firstChildSignal!: AbortSignal;
    const result = await runStepStageContract({
      space,
      stage: claudeCodeAuthAndRetryStage,
      requestSpec: { 'http.headers': required, upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ fetcher: () => testFetcher, repo: runtimeRepo }),
      next: async (_childReq, childScope) => {
        firstChildSignal = childScope.signal;
        return {
          http: { status: 401, statusText: 'Unauthorized', headers: [] as HttpHeaders },
          outcome: {
            kind: 'error' as const,
            error: { status: 401, source: 'upstream' as const, body: null },
          },
        };
      },
    });

    expect(firstChildSignal.aborted).toBe(true);
    expect(result.response.http).toBeNull();
    expect(result.response.outcome.kind).toBe('error');
    if (result.response.outcome.kind === 'error') {
      expect(result.response.outcome.error.status).toBe(429);
      expect(getHeader(result.response.outcome.error.headers ?? [], 'retry-after')).toBe('12');
    }
  });

  test('freshly-minted token 401 surfaces verbatim without invalidating or retrying', async () => {
    seedAccount({ accessToken: null });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_fresh',
      refresh_token: 'rt_v2',
      expires_in: 600,
      scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const nextSpy = vi.fn(async () => ({
      http: { status: 401, statusText: 'Unauthorized', headers: [['x-req', '1']] as HttpHeaders },
      outcome: {
        kind: 'error' as const,
        error: {
          status: 401,
          source: 'upstream' as const,
          headers: [['x-req', '1']] as HttpHeaders,
          body: new TextEncoder().encode(JSON.stringify({ error: { type: 'authentication_error', message: 'still expired' } })),
        },
      },
    }));

    const result = await runStepStageContract({
      space,
      stage: claudeCodeAuthAndRetryStage,
      requestSpec: { 'http.headers': required, upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ fetcher: () => testFetcher, repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(result.response.http?.status).toBe(401);
    expect(currentState().accounts[0].accessToken?.token).toBe('at_fresh');
  });
});

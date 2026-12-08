import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createChatGPTAuthAndRetryStage } from '../../../../src/pipelines/common/stages/auth-retry.ts';
import type {
  ChatGPTAccessTokenEntry,
  ChatGPTAccountCredential,
  ChatGPTQuotaSnapshotEntryMap,
  ChatGPTUpstreamState,
} from '../../../../src/state.ts';
import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from '../../../upstream-state-repo.ts';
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

const upstreamId = 'up_chatgpt_auth';
const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;

const activeAccount: ChatGPTAccountCredential = {
  chatgptAccountId: 'acc',
  refresh_token: 'rt_v1',
  state: 'active',
  state_updated_at: '2026-01-01T00:00:00Z',
  openaiDeviceId: '11111111-2222-4333-8444-555555555555',
  accessToken: { token: 'at_cached', expiresAt: farFutureMs, refreshedAt: '2026-01-01T00:00:00Z' },
  quotaSnapshot: null,
};

const makeRecord = (state: ChatGPTUpstreamState): UpstreamRecord => ({
  id: upstreamId,
  kind: 'chatgpt',
  name: 'ChatGPT Auth Test',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' }] },
  state,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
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

let currentRecord: UpstreamRecord;
let repoStub: UpstreamStateRepoStub;
let runtimeRepo: UpstreamRuntimeRepo;

const seedAccount = (overrides: Partial<ChatGPTAccountCredential> = {}): void => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount, ...overrides }] });
};

const currentState = (): ChatGPTUpstreamState => currentRecord.state as ChatGPTUpstreamState;

beforeEach(() => {
  seedAccount();
  repoStub = createUpstreamStateRepoStub(() => currentRecord, state => {
    currentRecord = { ...currentRecord, state: state as ChatGPTUpstreamState };
  });
  runtimeRepo = { recordUpstreamMetric: async () => {}, upstreams: repoStub };
});

afterEach(() => vi.restoreAllMocks());

const compactSpace = defineUpstreamOpSpace<'openaiResponsesCompact'>();
const imageSpace = defineUpstreamOpSpace<'openaiImagesGenerations'>();

describe('createChatGPTAuthAndRetryStage', () => {
  test('wraps Authorization in Secret, attaches chatgpt-account-id, and persists quota via detach', async () => {
    let seenHeaders: HttpHeaders = [];
    const result = await runStepStageContract({
      space: compactSpace,
      stage: createChatGPTAuthAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      requestSpec: { 'http.headers': required, upstream: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [['content-type', 'application/json']],
        upstream: toUpstreamSnapshot(currentRecord),
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async childReq => {
        seenHeaders = childReq['http.headers'];
        return {
          http: {
            status: 200,
            statusText: 'OK',
            headers: [
              ['content-type', 'application/json'],
              ['x-codex-active-limit', 'premium'],
              ['x-codex-primary-used-percent', '42'],
              ['x-codex-primary-window-minutes', '300'],
              ['x-codex-primary-reset-after-seconds', '18000'],
            ] as HttpHeaders,
          },
          outcome: {
            kind: 'result' as const,
            value: { id: 'cmp_1', object: 'response.compaction', output: [] },
          },
        };
      },
    });

    const authHeader = seenHeaders.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
    expect(authHeader).toBeDefined();
    expect(isSecret(authHeader)).toBe(true);
    expect(unwrapSecret(authHeader!)).toBe('Bearer at_cached');
    expect(getHeader(seenHeaders, 'chatgpt-account-id')).toBe('acc');

    expect(result.response.outcome.kind).toBe('result');
    expect(result.background.length).toBeGreaterThan(0);
    expect(currentState().accounts[0].quotaSnapshot?.premium.data.primary_used_percent).toBe(42);
  });

  test('401 on cached token discards prior child call, refreshes token, and retries once', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_refreshed',
      refresh_token: 'rt_v2',
      id_token: idToken(),
      expires_in: 3600,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const observedBearers: string[] = [];
    const childSignals: AbortSignal[] = [];

    const result = await runStepStageContract({
      space: compactSpace,
      stage: createChatGPTAuthAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      requestSpec: { 'http.headers': required, upstream: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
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
                headers: [['content-type', 'application/json']] as HttpHeaders,
                body: new TextEncoder().encode(JSON.stringify({ error: { code: 'expired_token', message: 'expired' } })),
              },
            },
          };
        }

        // The first child call must already be aborted & discarded before the
        // retry executes.
        expect(childSignals[0]!.aborted).toBe(true);
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] as HttpHeaders },
          outcome: {
            kind: 'result' as const,
            value: { id: 'cmp_retry', object: 'response.compaction', output: [] },
          },
        };
      },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_refreshed']);
    expect(result.response.outcome.kind).toBe('result');
    expect(currentState().accounts[0].refresh_token).toBe('rt_v2');
    expect(currentState().accounts[0].accessToken?.token).toBe('at_refreshed');
  });

  test('OAuth /token 429 + Retry-After converts to failover-eligible ProtocolError with http: null', async () => {
    seedAccount({ accessToken: null });
    const raw429Body = { error: { code: 'rate_limit_exceeded', message: 'Slow down' } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(raw429Body), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '75' },
    }));

    const nextSpy = vi.fn();
    const result = await runStepStageContract({
      space: compactSpace,
      stage: createChatGPTAuthAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      requestSpec: { 'http.headers': required, upstream: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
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
      expect(getHeader(error.headers ?? [], 'retry-after')).toBe('75');
      expect(JSON.parse(new TextDecoder().decode(error.body!))).toEqual(raw429Body);
    }
    // Rate limit must NOT mark credential terminal.
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('401 retry where OAuth /token returns 429 discards prior child call before returning in-place 429', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ error: 'rate_limited' }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '30' },
    }));

    let firstChildSignal!: AbortSignal;
    const result = await runStepStageContract({
      space: compactSpace,
      stage: createChatGPTAuthAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      requestSpec: { 'http.headers': required, upstream: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
      },
      services: stubUpstreamServices({ fetcher: () => testFetcher, repo: runtimeRepo }),
      next: async (_childReq, childScope) => {
        firstChildSignal = childScope.signal;
        return {
          http: { status: 401, statusText: 'Unauthorized', headers: [['content-type', 'application/json']] as HttpHeaders },
          outcome: {
            kind: 'error' as const,
            error: {
              status: 401,
              source: 'upstream' as const,
              body: new TextEncoder().encode(JSON.stringify({ error: { code: 'expired_token', message: 'expired' } })),
            },
          },
        };
      },
    });

    expect(firstChildSignal.aborted).toBe(true);
    expect(result.response.http).toBeNull();
    expect(result.response.outcome.kind).toBe('error');
    if (result.response.outcome.kind === 'error') {
      expect(result.response.outcome.error.status).toBe(429);
      expect(getHeader(result.response.outcome.error.headers ?? [], 'retry-after')).toBe('30');
    }
  });

  test('401 token_invalidated discards prior child call, persists session_terminated, and returns 503', async () => {
    let childSignal!: AbortSignal;
    const result = await runStepStageContract({
      space: compactSpace,
      stage: createChatGPTAuthAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      requestSpec: { 'http.headers': required, upstream: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async (_childReq, childScope) => {
        childSignal = childScope.signal;
        return {
          http: { status: 401, statusText: 'Unauthorized', headers: [['content-type', 'application/json']] as HttpHeaders },
          outcome: {
            kind: 'error' as const,
            error: {
              status: 401,
              source: 'upstream' as const,
              body: new TextEncoder().encode(JSON.stringify({ error: { code: 'token_invalidated', message: 'session ended' } })),
            },
          },
        };
      },
    });

    expect(childSignal.aborted).toBe(true);
    expect(result.response.http).toBeNull();
    expect(result.response.outcome.kind).toBe('error');
    if (result.response.outcome.kind === 'error') {
      expect(result.response.outcome.error.status).toBe(503);
    }
    expect(currentState().accounts[0].state).toBe('session_terminated');
    expect(currentState().accounts[0].state_message).toMatch(/session ended/);
  });

  test('access-only 401 preserves upstream 401 verbatim even if terminal persist fails', async () => {
    seedAccount({
      refresh_token: null,
      accessToken: { token: 'at_only', expiresAt: null, refreshedAt: 'now' },
    });
    repoStub.saveState.mockRejectedValueOnce(new Error('state write failed'));

    const upstreamBody = { error: { code: 'token_invalidated', message: 're-import required' } };
    const result = await runStepStageContract({
      space: compactSpace,
      stage: createChatGPTAuthAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      requestSpec: { 'http.headers': required, upstream: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        http: { status: 401, statusText: 'Unauthorized', headers: [['x-upstream-marker', 'kept']] as HttpHeaders },
        outcome: {
          kind: 'error' as const,
          error: {
            status: 401,
            source: 'upstream' as const,
            headers: [['x-upstream-marker', 'kept']] as HttpHeaders,
            body: new TextEncoder().encode(JSON.stringify(upstreamBody)),
          },
        },
      }),
    });

    expect(result.response.http?.status).toBe(401);
    expect(result.response.outcome.kind).toBe('error');
    if (result.response.outcome.kind === 'error') {
      expect(getHeader(result.response.outcome.error.headers ?? [], 'x-upstream-marker')).toBe('kept');
      expect(JSON.parse(new TextDecoder().decode(result.response.outcome.error.body!))).toEqual(upstreamBody);
    }
    expect(repoStub.saveState).toHaveBeenCalledTimes(1);
  });

  test('image quotaPolicy when-present skips detach on headerless 200 and preserves existing quota', async () => {
    const existingQuota: ChatGPTQuotaSnapshotEntryMap = {
      premium: {
        fetchedAt: 1,
        data: { observed_at: '2026-01-01T00:00:00Z', active_limit: 'premium', primary_used_percent: 42 },
      },
    };
    seedAccount({
      accessToken: { token: 'at_cached', expiresAt: farFutureMs, refreshedAt: 'now', planType: 'plus' },
      quotaSnapshot: existingQuota,
    });

    const result = await runStepStageContract({
      space: imageSpace,
      stage: createChatGPTAuthAndRetryStage('openaiImagesGenerations', {
        quotaPolicy: 'when-present',
        checkImagePlan: true,
      }),
      requestSpec: { 'http.headers': required, upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: stubUpstreamModel({ id: 'gpt-image-2', upstreamModelId: 'gpt-image-2', kind: 'image' }),
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] as HttpHeaders },
        outcome: { kind: 'result' as const, value: { created: 1, data: [{ b64_json: 'aW1hZ2U=' }] } },
      }),
    });

    expect(result.response.outcome.kind).toBe('result');
    // Only the OAuth single-flight anchor ran in background — no quota persist
    // worker was detached and storage was never written.
    expect(result.background).toHaveLength(1);
    expect(repoStub.saveState).not.toHaveBeenCalled();
    expect(currentState().accounts[0].quotaSnapshot).toEqual(existingQuota);
  });

  test('image 401 retry retains sibling Free-plan winner and rejects with 403 without a second upstream call', async () => {
    seedAccount({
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
        http: { status: 401, statusText: 'Unauthorized', headers: [['content-type', 'application/json']] as HttpHeaders },
        outcome: {
          kind: 'error' as const,
          error: {
            status: 401,
            source: 'upstream' as const,
            body: new TextEncoder().encode(JSON.stringify({ error: { code: 'expired_token', message: 'expired' } })),
          },
        },
      };
    });

    const result = await runStepStageContract({
      space: imageSpace,
      stage: createChatGPTAuthAndRetryStage('openaiImagesGenerations', {
        quotaPolicy: 'when-present',
        checkImagePlan: true,
      }),
      requestSpec: { 'http.headers': required, upstream: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(result.response.http).toBeNull();
    expect(result.response.outcome.kind).toBe('error');
    if (result.response.outcome.kind === 'error') {
      expect(result.response.outcome.error.status).toBe(403);
    }
    expect(currentState().accounts[0].accessToken).toEqual(winner);
  });

  test('401 after an initial fresh mint still checks sibling retained token and retries once', async () => {
    seedAccount({ accessToken: null });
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

    const result = await runStepStageContract({
      space: compactSpace,
      stage: createChatGPTAuthAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      requestSpec: { 'http.headers': required, upstream: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { 'http.headers': required, upstream: required },
      childResponseSpec: { http: required, outcome: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
      },
      services: stubUpstreamServices({ fetcher: () => testFetcher, repo: runtimeRepo }),
      next: async childReq => {
        const auth = childReq['http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        const bearer = unwrapSecret(auth!);
        observedBearers.push(bearer);
        if (observedBearers.length === 1) {
          // Simulate a concurrent isolate writing a newer access token before
          // our 401 invalidation CAS executes.
          seedAccount({ refresh_token: 'rt_sibling', accessToken: siblingWinner });
          return {
            http: { status: 401, statusText: 'Unauthorized', headers: [['content-type', 'application/json']] as HttpHeaders },
            outcome: {
              kind: 'error' as const,
              error: {
                status: 401,
                source: 'upstream' as const,
                body: new TextEncoder().encode(JSON.stringify({ error: { code: 'expired_token', message: 'expired' } })),
              },
            },
          };
        }
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] as HttpHeaders },
          outcome: {
            kind: 'result' as const,
            value: { id: 'cmp_recovered', object: 'response.compaction', output: [] },
          },
        };
      },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(observedBearers).toEqual(['Bearer at_cold_mint', 'Bearer at_sibling_winner']);
    expect(result.response.outcome.kind).toBe('result');
    expect(currentState().accounts[0].accessToken).toEqual(siblingWinner);
  });
});

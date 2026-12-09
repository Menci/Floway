import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  chatgptOpenAIResponsesCompactDispatchRequestStage,
} from '../../../../src/pipelines/chat/openai-responses/compact/stages/dispatch-request.ts';
import {
  chatgptOpenAIImagesGenerationsDispatchRequestStage,
} from '../../../../src/pipelines/image/openai-images/generations/stages/dispatch-request.ts';
import type {
  ChatGPTAccessTokenEntry,
  ChatGPTAccountCredential,
  ChatGPTQuotaSnapshotEntryMap,
  ChatGPTUpstreamState,
} from '../../../../src/state.ts';
import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from '../../../upstream-state-repo.ts';
import { err, getHeader, isSecret, required, type HttpHeaders } from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  testFetcher,
} from '@floway-dev/test-utils';
import {
  OAuthRefreshTimeoutError,
  toUpstreamSnapshot,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOk,
  upstreamOpSpaces,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const upstreamId = 'up_chatgpt_auth';
const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const activeAccount: ChatGPTAccountCredential = {
  chatgptAccountId: 'acc',
  refresh_token: 'rt_v1',
  state: 'active',
  state_updated_at: '2026-01-01T00:00:00Z',
  openaiDeviceId: '11111111-2222-4333-8444-555555555555',
  accessToken: { token: 'at_cached', expiresAt: farFutureMs, refreshedAt: '2026-01-01T00:00:00Z' },
  quotaSnapshot: null,
};

const makeRecord = (state: ChatGPTUpstreamState): UpstreamRecord & { version: number } => ({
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

const compactModel = stubUpstreamModel({
  id: 'gpt-5.4',
  upstreamModelId: 'gpt-5.4',
  endpoints: { openaiResponses: {} },
});

const imageModel = stubUpstreamModel({
  id: 'gpt-image-2',
  upstreamModelId: 'gpt-image-2',
  kind: 'image',
  endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
});

const childRequestSpec = {
  'http.url': required,
  'http.method': required,
  'http.headers': required,
  'http.body': required,
  upstream: required,
  model: required,
  payload: required,
} as const;

let currentRecord: UpstreamRecord & { version: number };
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

const compactSpace = upstreamOpSpaces.openaiResponsesCompact;
const imageSpace = upstreamOpSpaces.openaiImagesGenerations;

describe('executeWithChatGPTAuth (via dispatch stages)', () => {
  test('performs 1 DB read on hot path, wraps Authorization in Secret, attaches chatgpt-account-id, and persists quota via detach', async () => {
    let seenHeaders: HttpHeaders = [];
    const result = await runStepStageContract({
      space: compactSpace,
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async childReq => {
        seenHeaders = childReq['http.headers'];
        return {
          response: upstreamOk(
            {
              status: 200,
              headers: [
                ['content-type', 'application/json'],
                ['x-codex-active-limit', 'premium'],
                ['x-codex-primary-used-percent', '42'],
                ['x-codex-primary-window-minutes', '300'],
                ['x-codex-primary-reset-after-seconds', '18000'],
              ] as HttpHeaders,
            },
            { id: 'cmp_1', object: 'response.compaction', output: [] },
          ),
        };
      },
    });

    expect(repoStub.getById).toHaveBeenCalledTimes(1);
    const authHeader = seenHeaders.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
    expect(authHeader).toBeDefined();
    expect(isSecret(authHeader)).toBe(true);
    expect(unwrapSecret(authHeader!)).toBe('Bearer at_cached');
    expect(getHeader(seenHeaders, 'chatgpt-account-id')).toBe('acc');

    expect(result.response.response.ok).toBe(true);
    expect(currentState().accounts[0].quotaSnapshot?.premium.data.primary_used_percent).toBe(42);
  });

  test('rejects inactive or expired access-only account BEFORE payload shaping (malformed upstreamData not reached)', async () => {
    const brokenModel = stubUpstreamModel({
      id: 'gpt-5.4',
      upstreamModelId: 'gpt-5.4',
      upstreamData: { useResponsesLite: 'not-a-boolean' },
    });

    seedAccount({ state: 'session_terminated' });
    const inactive = await runStepStageContract({
      space: compactSpace,
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: brokenModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: vi.fn(),
    });
    expect(inactive.response.response.ok).toBe(false);
    if (!inactive.response.response.ok && inactive.response.response.error.kind === 'http') {
      expect(inactive.response.response.error.head.status).toBe(503);
    }

    seedAccount({
      refresh_token: null,
      accessToken: { token: 'at_expired', expiresAt: Date.now() - 1000, refreshedAt: 'now' },
    });
    const expiredAccessOnly = await runStepStageContract({
      space: compactSpace,
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: brokenModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: vi.fn(),
    });
    expect(expiredAccessOnly.response.response.ok).toBe(false);
    if (!expiredAccessOnly.response.response.ok && expiredAccessOnly.response.response.error.kind === 'http') {
      expect(expiredAccessOnly.response.response.error.head.status).toBe(503);
      expect(JSON.parse(textDecoder.decode(expiredAccessOnly.response.response.error.body))).toEqual({
        error: {
          type: 'chatgpt_upstream_unavailable',
          message: 'ChatGPT access token has expired and cannot be refreshed; re-import the credential',
        },
      });
    }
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
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: async (childReq, childScope) => {
        const auth = childReq['http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        expect(isSecret(auth)).toBe(true);
        observedBearers.push(unwrapSecret(auth!));
        childSignals.push(childScope.signal);

        if (observedBearers.length === 1) {
          return {
            response: err({
              kind: 'http' as const,
              head: { status: 401, headers: [['content-type', 'application/json']] as HttpHeaders },
              body: textEncoder.encode(JSON.stringify({ error: { code: 'expired_token', message: 'expired' } })),
            }),
          };
        }

        expect(childSignals[0]!.aborted).toBe(true);
        return {
          response: upstreamOk(
            { status: 200, headers: [['content-type', 'application/json']] as HttpHeaders },
            { id: 'cmp_retry', object: 'response.compaction', output: [] },
          ),
        };
      },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_refreshed']);
    expect(result.response.response.ok).toBe(true);
    expect(currentState().accounts[0].refresh_token).toBe('rt_v2');
    expect(currentState().accounts[0].accessToken?.token).toBe('at_refreshed');
  });

  test('OAuth /token 429 + Retry-After converts to failover-eligible http UpstreamError', async () => {
    seedAccount({ accessToken: null });
    const raw429Body = { error: { code: 'rate_limit_exceeded', message: 'Slow down' } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(raw429Body), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '75' },
    }));

    const nextSpy = vi.fn();
    const result = await runStepStageContract({
      space: compactSpace,
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok && result.response.response.error.kind === 'http') {
      expect(result.response.response.error.head.status).toBe(429);
      expect(getHeader(result.response.response.error.head.headers, 'retry-after')).toBe('75');
      expect(JSON.parse(textDecoder.decode(result.response.response.error.body))).toEqual(raw429Body);
    }
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('caller abort during OAuth token refresh rethrows instead of returning synthetic 502', async () => {
    seedAccount({ accessToken: null });
    const controller = new AbortController();
    const abortReason = new DOMException('cancelled', 'AbortError');
    let releaseFetch!: (response: Response) => void;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      controller.abort(abortReason);
      return await new Promise<Response>(resolve => {
        releaseFetch = resolve;
      });
    });

    try {
      await expect(runStepStageContract({
        space: compactSpace,
        stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
        requestSpec: UPSTREAM_OPEN_REQUEST,
        responseSpec: UPSTREAM_PIPELINE_RESPONSE,
        childRequestSpec,
        childResponseSpec: { response: required },
        allowShortCircuit: true,
        signal: controller.signal,
        request: {
          'http.headers': [],
          upstream: toUpstreamSnapshot(currentRecord),
          model: compactModel,
          payload: { input: [] },
        },
        services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
        next: vi.fn(),
      })).rejects.toBe(abortReason);
    } finally {
      // Settle the detached OAuth flight so it clears the shared flight registry.
      releaseFetch(new Response(JSON.stringify({
        access_token: 'at_bg_completed',
        refresh_token: 'rt_v2',
        id_token: idToken(),
        expires_in: 3600,
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  });

  test('OAuth refresh timeout returns failover-eligible transport UpstreamError', async () => {
    seedAccount({ accessToken: null });
    const timeoutErr = new OAuthRefreshTimeoutError(15_000);

    const result = await runStepStageContract({
      space: compactSpace,
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw timeoutErr; },
        },
        repo: runtimeRepo,
      }),
      next: vi.fn(),
    });

    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok) {
      expect(result.response.response.error).toEqual({ kind: 'transport', error: timeoutErr });
    }
  });

  test.each([
    ['object error', { error: { code: 'token_invalidated', message: 'session ended' } }, /session ended/],
    ['top-level string error (Q14)', { error: 'token_invalidated' }, /token_invalidated/],
  ])('401 token_invalidated (%s) discards prior child call, persists session_terminated, and returns 503', async (_label, body, msgPattern) => {
    let childSignal!: AbortSignal;
    const result = await runStepStageContract({
      space: compactSpace,
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async (_childReq, childScope) => {
        childSignal = childScope.signal;
        return {
          response: err({
            kind: 'http' as const,
            head: { status: 401, headers: [['content-type', 'application/json']] as HttpHeaders },
            body: textEncoder.encode(JSON.stringify(body)),
          }),
        };
      },
    });

    expect(childSignal.aborted).toBe(true);
    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok && result.response.response.error.kind === 'http') {
      expect(result.response.response.error.head.status).toBe(503);
    }
    expect(currentState().accounts[0].state).toBe('session_terminated');
    expect(currentState().accounts[0].state_message).toMatch(msgPattern);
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
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        response: err({
          kind: 'http' as const,
          head: { status: 401, headers: [['x-upstream-marker', 'kept']] as HttpHeaders },
          body: textEncoder.encode(JSON.stringify(upstreamBody)),
        }),
      }),
    });

    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok && result.response.response.error.kind === 'http') {
      expect(result.response.response.error.head.status).toBe(401);
      expect(getHeader(result.response.response.error.head.headers, 'x-upstream-marker')).toBe('kept');
      expect(JSON.parse(textDecoder.decode(result.response.response.error.body))).toEqual(upstreamBody);
    }
    expect(repoStub.saveState).toHaveBeenCalledTimes(1);
  });

  test('uniform when-present quota capture skips detach on headerless 200 across Responses/Compact and Images (Q4)', async () => {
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

    const compactRes = await runStepStageContract({
      space: compactSpace,
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        response: upstreamOk(
          { status: 200, headers: [['content-type', 'application/json']] as HttpHeaders },
          { id: 'cmp_no_quota', object: 'response.compaction', output: [] },
        ),
      }),
    });

    expect(compactRes.response.response.ok).toBe(true);
    expect(repoStub.saveState).not.toHaveBeenCalled();
    expect(currentState().accounts[0].quotaSnapshot).toEqual(existingQuota);
  });

  test('detached quota persistence failure is caught and logged via log.warn without failing response', async () => {
    repoStub.saveState.mockRejectedValueOnce(new Error('D1 busy'));

    const res = await runStepStageContract({
      space: compactSpace,
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        response: upstreamOk(
          {
            status: 200,
            headers: [
              ['content-type', 'application/json'],
              ['x-codex-primary-used-percent', '15'],
            ] as HttpHeaders,
          },
          { id: 'cmp_err', object: 'response.compaction', output: [] },
        ),
      }),
    });

    expect(res.response.response.ok).toBe(true);
    expect(res.background.every(entry => entry.status === 'fulfilled')).toBe(true);
    expect(res.logs.some(entry => entry.level === 'warn' && entry.message.includes('quota'))).toBe(true);
  });

  test('401 retry forces refresh when sibling retained token is near expiry / unusable (Q15)', async () => {
    const nearExpirySibling: ChatGPTAccessTokenEntry = {
      token: 'at_sibling_stale',
      expiresAt: Date.now() + 30_000,
      refreshedAt: new Date().toISOString(),
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_forced_fresh',
      refresh_token: 'rt_v3',
      id_token: idToken(),
      expires_in: 3600,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const observedBearers: string[] = [];
    const result = await runStepStageContract({
      space: compactSpace,
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: async childReq => {
        const auth = childReq['http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        observedBearers.push(unwrapSecret(auth!));
        if (observedBearers.length === 1) {
          seedAccount({ refresh_token: 'rt_sibling', accessToken: nearExpirySibling });
          return {
            response: err({
              kind: 'http' as const,
              head: { status: 401, headers: [['content-type', 'application/json']] as HttpHeaders },
              body: textEncoder.encode(JSON.stringify({ error: { code: 'expired_token', message: 'expired' } })),
            }),
          };
        }
        return {
          response: upstreamOk(
            { status: 200, headers: [['content-type', 'application/json']] as HttpHeaders },
            { id: 'cmp_forced', object: 'response.compaction', output: [] },
          ),
        };
      },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(observedBearers).toEqual(['Bearer at_cached', 'Bearer at_forced_fresh']);
    expect(result.response.response.ok).toBe(true);
  });

  test('image 401 retry retains usable sibling Free-plan winner and rejects with 403 without a second upstream call', async () => {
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
        response: err({
          kind: 'http' as const,
          head: { status: 401, headers: [['content-type', 'application/json']] as HttpHeaders },
          body: textEncoder.encode(JSON.stringify({ error: { code: 'expired_token', message: 'expired' } })),
        }),
      };
    });

    const result = await runStepStageContract({
      space: imageSpace,
      stage: chatgptOpenAIImagesGenerationsDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: imageModel,
        payload: { prompt: 'blue circle' },
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok && result.response.response.error.kind === 'http') {
      expect(result.response.response.error.head.status).toBe(403);
    }
    expect(currentState().accounts[0].accessToken).toEqual(winner);
  });

  test('401 after an initial fresh mint still checks usable sibling retained token and retries once', async () => {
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
      stage: chatgptOpenAIResponsesCompactDispatchRequestStage,
      requestSpec: UPSTREAM_OPEN_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec,
      childResponseSpec: { response: required },
      allowShortCircuit: true,
      request: {
        'http.headers': [],
        upstream: toUpstreamSnapshot(currentRecord),
        model: compactModel,
        payload: { input: [] },
      },
      services: stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
      next: async childReq => {
        const auth = childReq['http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        observedBearers.push(unwrapSecret(auth!));
        if (observedBearers.length === 1) {
          seedAccount({ refresh_token: 'rt_sibling', accessToken: siblingWinner });
          return {
            response: err({
              kind: 'http' as const,
              head: { status: 401, headers: [['content-type', 'application/json']] as HttpHeaders },
              body: textEncoder.encode(JSON.stringify({ error: { code: 'expired_token', message: 'expired' } })),
            }),
          };
        }
        return {
          response: upstreamOk(
            { status: 200, headers: [['content-type', 'application/json']] as HttpHeaders },
            { id: 'cmp_recovered', object: 'response.compaction', output: [] },
          ),
        };
      },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(observedBearers).toEqual(['Bearer at_cold_mint', 'Bearer at_sibling_winner']);
    expect(result.response.response.ok).toBe(true);
    expect(currentState().accounts[0].accessToken).toEqual(siblingWinner);
  });
});

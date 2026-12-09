import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { claudeCodeGateAccountStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/gate-account.ts';
import { claudeCodeSpace } from '../../../../../src/pipelines/space.ts';
import type {
  ClaudeCodeAccessTokenEntry,
  ClaudeCodeAccountCredential,
  ClaudeCodeUpstreamState,
} from '../../../../../src/state.ts';
import { carryResources, createStream, err, getHeader, ok, optional, required, type Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_gate';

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
  name: 'CC Gate',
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
  model: required,
} as const;

const childRequestSpec = {
  upstream: required,
  model: required,
  'claudeCode.account': required,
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
let runtimeRepo: UpstreamRuntimeRepo;

const seedAccount = (overrides: Partial<ClaudeCodeAccountCredential> = {}): void => {
  const account = { ...activeAccount, ...overrides } as ClaudeCodeAccountCredential;
  currentRecord = makeRecord({ accounts: [account] });
};

beforeEach(() => {
  seedAccount();
  getByIdSpy = vi.fn(async () => ({ ...currentRecord }));
  runtimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: getByIdSpy,
      saveState: async () => {},
    },
  };
});

afterEach(() => vi.restoreAllMocks());

describe('claudeCodeGateAccountStage', () => {
  test('reads state once and forwards active account to child stages', async () => {
    let observedAccount: ClaudeCodeAccountCredential | undefined;

    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeGateAccountStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async (childReq, childScope) => {
        observedAccount = childReq['claudeCode.account'];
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

    expect(getByIdSpy).toHaveBeenCalledTimes(1);
    expect(observedAccount).toEqual(activeAccount);
    expect(result.response.response.ok).toBe(true);
  });

  test('short-circuits pre-aborted callers before reading upstream state', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled', 'AbortError');
    controller.abort(reason);
    const nextSpy = vi.fn();

    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeGateAccountStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      signal: controller.signal,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(getByIdSpy).not.toHaveBeenCalled();
    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response['outbound.http.head']).toEqual(err({ kind: 'aborted', reason }));
    expect(result.response.response).toEqual(err({ kind: 'aborted', reason }));
  });

  test('rejects non-active account with synthetic 503', async () => {
    seedAccount({ state: 'session_terminated', stateMessage: 'revoked' });
    const nextSpy = vi.fn();

    const result = await runStepStageContract({
      space: claudeCodeSpace,
      stage: claudeCodeGateAccountStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(nextSpy).not.toHaveBeenCalled();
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

  test('rejects cached quota deadline with synthetic 429 and retry-after', async () => {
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
      space: claudeCodeSpace,
      stage: claudeCodeGateAccountStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(nextSpy).not.toHaveBeenCalled();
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
});

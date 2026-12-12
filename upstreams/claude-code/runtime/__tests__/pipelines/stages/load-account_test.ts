import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { claudeCodeAccountSpace } from '../../../src/pipelines/index.ts';
import { claudeCodeLoadAccountStage } from '../../../src/pipelines/stages/load-account.ts';
import {
  compose,
  createStream,
  defineTerminal,
  err,
  getHeader,
  required,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { runPipeline } from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  toUpstreamSnapshot,
  OPERATION_RESPONSE,
  upstreamSpace,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices } from '@floway-dev/upstream/testing';
import type {
  ClaudeCodeAccessTokenEntry,
  ClaudeCodeAccountCredential,
  ClaudeCodeUpstreamState,
} from '@floway-dev/upstream-claude-code-shared';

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
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

const makeLoadAccountPipeline = (
  onNext: (
    account: ClaudeCodeAccountCredential,
    scope: StageScope<unknown>,
  ) => Promise<{
    response: ProtocolOperationResult<'anthropicMessages'>;
  }>,
) =>
  compose({
    name: 'test:claude-code-load-account',
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages, claudeCodeAccountSpace],
    request: {
      upstream: required,
      model: required,
    },
    response: OPERATION_RESPONSE,
    stages: [
      claudeCodeLoadAccountStage,
      defineTerminal({
        name: 'test:next',
        request: { 'claudeCode.account': required<ClaudeCodeAccountCredential>() },
        response: {
          response: required<ProtocolOperationResult<'anthropicMessages'>>(),
        },
        execute: async (req, scope) => await onNext(req['claudeCode.account'], scope),
      }),
    ],
  });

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

describe('claudeCodeLoadAccountStage', () => {
  test('reads state once and forwards active account to child stages', async () => {
    expect(claudeCodeLoadAccountStage.name).toBe('claude-code:load-account');

    let observedAccount: ClaudeCodeAccountCredential | undefined;
    const pipeline = makeLoadAccountPipeline(async (account, childScope) => {
      observedAccount = account;
      const emptyStream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(
        childScope,
        () => (async function* () {})(),
      );
      return {
        response: operationOk({ status: 200, headers: [] }, emptyStream),
      };
    });

    const result = await runPipeline(
      pipeline,
      {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(getByIdSpy).toHaveBeenCalledTimes(1);
    expect(observedAccount).toEqual(activeAccount);
    expect(result.response.response.ok).toBe(true);
  });

  test('short-circuits pre-aborted callers before reading upstream state', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled', 'AbortError');
    controller.abort(reason);
    const nextSpy = vi.fn();

    const result = await runPipeline(
      makeLoadAccountPipeline(nextSpy),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
      { signal: controller.signal },
    );

    expect(getByIdSpy).not.toHaveBeenCalled();
    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response.response).toEqual(err({ kind: 'aborted', reason }));
  });

  test('rejects non-active account with synthetic 503', async () => {
    seedAccount({ state: 'session_terminated', stateMessage: 'revoked' });
    const nextSpy = vi.fn();

    const result = await runPipeline(
      makeLoadAccountPipeline(nextSpy),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response.response).toEqual(err({
      kind: 'protocol',
      head: { status: 503, headers: [] },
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

    const result = await runPipeline(
      makeLoadAccountPipeline(nextSpy),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response.response.ok).toBe(false);
    if (!result.response.response.ok) {
      expect(result.response.response.error.kind).toBe('protocol');
      if (result.response.response.error.kind === 'protocol') {
        expect(result.response.response.error.head.status).toBe(429);
        expect(getHeader(result.response.response.error.head.headers, 'retry-after')).toBeTruthy();
        expect(result.response.response.error.error).toEqual({
          type: 'error',
          error: {
            type: 'rate_limit_error',
            message: `Claude Code upstream rate-limited until ${resetIso}`,
          },
        });
      }
    }
  });
});

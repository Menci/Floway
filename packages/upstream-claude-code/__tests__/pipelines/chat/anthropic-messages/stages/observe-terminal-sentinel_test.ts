import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { claudeCodeObserveTerminalSentinelStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/observe-terminal-sentinel.ts';
import type {
  ClaudeCodeAccountCredential,
  ClaudeCodeUpstreamState,
} from '../../../../../src/state.ts';
import {
  compose,
  defineTerminal,
  err,
  ok,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  runPipeline,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  toUpstreamSnapshot,
  upstreamBaseSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_sentinel';

const activeAccount: ClaudeCodeAccountCredential = {
  accountUuid: 'acc-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: {
    token: 'at_cached',
    expiresAt: Date.now() + 3_600_000,
    refreshedAt: '2026-01-01T00:00:00Z',
  },
  quotaSnapshot: null,
  usageProbeSnapshot: null,
};

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord & { version: number } => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'CC Sentinel',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { accounts: [{ email: 'a@b.com', accountUuid: 'acc-1', organizationUuid: null, subscriptionType: 'max', rateLimitTier: null }] },
  state,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

const makeSentinelPipeline = (
  outcome: {
    'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
    response: Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>;
  },
) =>
  compose({
    name: 'test:claude-code-observe-terminal-sentinel',
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
    request: { upstream: required },
    response: {
      'outbound.http.head': required,
      response: required,
    },
    stages: [
      claudeCodeObserveTerminalSentinelStage,
      defineTerminal({
        name: 'test:emit-response',
        response: {
          'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
          response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
        },
        execute: async () => outcome,
      }),
    ],
  });

let currentRecord: UpstreamRecord & { version: number };
let saveStateSpy: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['upstreams']['saveState']>>;
let runtimeRepo: UpstreamRuntimeRepo;

const currentState = (): ClaudeCodeUpstreamState => currentRecord.state as ClaudeCodeUpstreamState;

const seedAccount = (): void => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount }] });
};

beforeEach(() => {
  seedAccount();
  saveStateSpy = vi.fn(async (_id, mutate) => {
    currentRecord = { ...currentRecord, state: mutate(currentRecord.state, currentRecord.version) };
  });
  runtimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...currentRecord }),
      saveState: saveStateSpy,
    },
  };
});

afterEach(() => vi.restoreAllMocks());

describe('claudeCodeObserveTerminalSentinelStage', () => {
  test('400 organization disabled and 403 OAuth banned sentinels flip active state via detach while unrelated 400 leaves state active', async () => {
    expect(claudeCodeObserveTerminalSentinelStage.name).toBe('claude-code:anthropic-messages:observe-terminal-sentinel');

    const disabledBody = {
      type: 'error' as const,
      error: { type: 'invalid_request_error', message: 'This organization has been disabled' },
    };
    const disabledRes = await runPipeline(
      makeSentinelPipeline({
        'outbound.http.head': ok({ status: 400, headers: [['content-type', 'application/json']] as HttpHeaders }),
        response: err({ kind: 'protocol' as const, error: disabledBody }),
      }),
      { upstream: toUpstreamSnapshot(currentRecord) },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(disabledRes.response.response.ok).toBe(false);
    expect(currentState().accounts[0].state).toBe('refresh_failed');
    expect(currentState().accounts[0].stateMessage).toMatch(/organization has been disabled/i);
    expect(currentState().accounts[0].accessToken).toBeNull();

    seedAccount();
    const bannedBody = {
      error: { type: 'permission_error', message: 'OAuth authentication is currently not allowed for this organization' },
    };
    await runPipeline(
      makeSentinelPipeline({
        'outbound.http.head': ok({ status: 403, headers: [['content-type', 'application/json']] as HttpHeaders }),
        response: err({ kind: 'raw' as const, body: { kind: 'json' as const, value: bannedBody } }),
      }),
      { upstream: toUpstreamSnapshot(currentRecord) },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(currentState().accounts[0].state).toBe('refresh_failed');
    expect(currentState().accounts[0].stateMessage).toMatch(/oauth authentication is currently not allowed/i);

    seedAccount();
    saveStateSpy.mockClear();
    await runPipeline(
      makeSentinelPipeline({
        'outbound.http.head': ok({ status: 400, headers: [['content-type', 'application/json']] as HttpHeaders }),
        response: err({
          kind: 'protocol' as const,
          error: {
            type: 'error' as const,
            error: { type: 'invalid_request_error', message: 'max_tokens invalid' },
          },
        }),
      }),
      { upstream: toUpstreamSnapshot(currentRecord) },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(saveStateSpy).not.toHaveBeenCalled();
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('catches detached sentinel persistence errors and logs via log.warn', async () => {
    saveStateSpy.mockRejectedValueOnce(new Error('D1 write error'));
    const disabledBody = {
      type: 'error' as const,
      error: { type: 'invalid_request_error', message: 'This organization has been disabled' },
    };

    const res = await runPipeline(
      makeSentinelPipeline({
        'outbound.http.head': ok({ status: 400, headers: [['content-type', 'application/json']] as HttpHeaders }),
        response: err({ kind: 'protocol' as const, error: disabledBody }),
      }),
      { upstream: toUpstreamSnapshot(currentRecord) },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(res.background.every(entry => entry.status === 'fulfilled')).toBe(true);
    expect(res.logs.some(entry => entry.level === 'warn' && entry.message.includes('sentinel'))).toBe(true);
  });
});

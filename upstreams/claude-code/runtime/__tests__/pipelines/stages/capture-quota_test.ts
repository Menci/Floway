import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { claudeCodeCaptureQuotaStage } from '../../../src/pipelines/stages/capture-quota.ts';
import {
  compose,
  createStream,
  defineTerminal,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  rawError,
  toUpstreamSnapshot,
  transportError,
  upstreamSpace,
  type ProtocolOperationResult,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices } from '@floway-dev/upstream/testing';
import type {
  ClaudeCodeAccountCredential,
  ClaudeCodeUpstreamState,
} from '@floway-dev/upstream-claude-code-shared';

const upstreamId = 'up_cc_quota';

const sonnetModel = stubUpstreamModel({
  id: 'claude-sonnet-4-5',
  upstreamModelId: 'claude-sonnet-4-5-20250929',
  endpoints: { anthropicMessages: {} },
});

const activeAccount: ClaudeCodeAccountCredential = {
  accountUuid: 'acc-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: null,
  quotaSnapshot: null,
  usageProbeSnapshot: null,
};

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord & { version: number } => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'CC Quota',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { accounts: [{ email: 'a@b.com', accountUuid: 'acc-1', organizationUuid: null, subscriptionType: 'max', rateLimitTier: null }] },
  state,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

type AnthropicOperationResult = ProtocolOperationResult<'anthropicMessages'>;

const makeQuotaPipeline = (
  buildResponse: (scope: Parameters<typeof createStream>[0]) => AnthropicOperationResult,
) =>
  compose({
    name: 'test:claude-code-capture-quota',
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
    request: {
      upstream: required,
      model: required,
    },
    response: { response: required },
    stages: [
      claudeCodeCaptureQuotaStage,
      defineTerminal({
        name: 'test:emit-response',
        response: { response: required<AnthropicOperationResult>() },
        execute: async (_req, scope) => ({ response: buildResponse(scope) }),
      }),
    ],
  });

const okAnthropicResponse = (
  headers: HttpHeaders,
) => (scope: Parameters<typeof createStream>[0]): AnthropicOperationResult =>
  operationOk({ status: 200, headers }, createStream(scope, () => (async function* () {})()));

let currentRecord: UpstreamRecord & { version: number };
let saveStateSpy: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['upstreams']['saveState']>>;
let runtimeRepo: UpstreamRuntimeRepo;

const currentState = (): ClaudeCodeUpstreamState => currentRecord.state as ClaudeCodeUpstreamState;

beforeEach(() => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount }] });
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

describe('claudeCodeCaptureQuotaStage', () => {
  test('persists quota snapshot via detach on 2xx ok and 429 raw/protocol responses', async () => {
    expect(claudeCodeCaptureQuotaStage.name).toBe('claude-code:capture-quota');

    const res = await runPipeline(
      makeQuotaPipeline(okAnthropicResponse([
        ['anthropic-ratelimit-unified-status', 'allowed'],
        ['anthropic-ratelimit-unified-5h-utilization', '0.25'],
      ])),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(res.background.length).toBeGreaterThan(0);
    expect(currentState().accounts[0].quotaSnapshot?.modelId).toBe('claude-sonnet-4-5-20250929');
    expect(currentState().accounts[0].quotaSnapshot?.data.status).toBe('allowed');

    const res429 = await runPipeline(
      makeQuotaPipeline(() => rawError(
        {
          status: 429,
          headers: [
            ['anthropic-ratelimit-unified-status', 'rejected'],
            ['anthropic-ratelimit-unified-5h-utilization', '1.0'],
          ] as HttpHeaders,
        },
        { kind: 'text', text: 'rate limited' },
      )),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(res429.background.length).toBeGreaterThan(0);
    expect(currentState().accounts[0].quotaSnapshot?.data.status).toBe('rejected');
  });

  test('skips detach on headerless 200, 401/500 responses, and transport/aborted failures', async () => {
    for (const buildResponse of [
      okAnthropicResponse([['content-type', 'text/event-stream']]),
      () => rawError({ status: 401, headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders }, { kind: 'none' }),
      () => rawError({ status: 500, headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders }, { kind: 'none' }),
      () => transportError(new Error('truncated body'), { status: 200, headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders }),
      () => transportError(new Error('truncated body'), { status: 429, headers: [['anthropic-ratelimit-unified-status', 'rejected']] as HttpHeaders }),
      () => transportError(new Error('reset')),
    ] as Array<(scope: Parameters<typeof createStream>[0]) => AnthropicOperationResult>) {
      const res = await runPipeline(
        makeQuotaPipeline(buildResponse),
        {
          upstream: toUpstreamSnapshot(currentRecord),
          model: sonnetModel,
        },
        stubUpstreamServices({ repo: runtimeRepo }),
      );

      expect(res.background).toHaveLength(0);
    }
    expect(saveStateSpy).not.toHaveBeenCalled();
  });

  test('catches detached persistence errors and logs via log.warn', async () => {
    saveStateSpy.mockRejectedValueOnce(new Error('D1 quota write conflict'));

    const res = await runPipeline(
      makeQuotaPipeline(okAnthropicResponse([
        ['anthropic-ratelimit-unified-status', 'allowed'],
      ])),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(res.background.every(entry => entry.status === 'fulfilled')).toBe(true);
    expect(res.logs.some(entry => entry.level === 'warn' && entry.message.includes('quota'))).toBe(true);
  });
});

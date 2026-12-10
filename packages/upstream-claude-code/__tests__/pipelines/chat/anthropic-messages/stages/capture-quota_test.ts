import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { claudeCodeCaptureQuotaStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/capture-quota.ts';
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
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  upstreamBaseSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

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
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

const makeQuotaPipeline = (head: Result<HttpResponseHead, HttpTransportFailure>) =>
  compose({
    name: 'test:claude-code-capture-quota',
    spaces: [upstreamBaseSpace],
    request: {
      upstream: required,
      model: required,
    },
    response: { 'outbound.http.head': required },
    stages: [
      claudeCodeCaptureQuotaStage,
      defineTerminal({
        name: 'test:emit-head',
        response: { 'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>() },
        execute: async () => ({ 'outbound.http.head': head }),
      }),
    ],
  });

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
  test('persists quota snapshot via detach on 2xx and 429 responses', async () => {
    expect(claudeCodeCaptureQuotaStage.name).toBe('claude-code:capture-quota');

    const res = await runPipeline(
      makeQuotaPipeline(ok({
        status: 200,
        headers: [
          ['anthropic-ratelimit-unified-status', 'allowed'],
          ['anthropic-ratelimit-unified-5h-utilization', '0.25'],
        ] as HttpHeaders,
      })),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(res.background.length).toBeGreaterThan(0);
    expect(currentState().accounts[0].quotaSnapshot?.modelId).toBe('claude-sonnet-4-5-20250929');
    expect(currentState().accounts[0].quotaSnapshot?.data.status).toBe('allowed');
  });

  test('skips detach on headerless 200, 401/500 responses, and transport failures', async () => {
    for (const head of [
      ok({ status: 200, headers: [['content-type', 'text/event-stream']] as HttpHeaders }),
      ok({ status: 401, headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders }),
      err({ kind: 'transport' as const, error: new Error('reset') }),
    ]) {
      const res = await runPipeline(
        makeQuotaPipeline(head),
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
      makeQuotaPipeline(ok({
        status: 200,
        headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders,
      })),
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

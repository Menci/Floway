import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { claudeCodeCaptureQuotaStage } from '../../../src/pipelines/stages/capture-quota.ts';
import {
  compose,
  defineTerminal,
  err,
  ok,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  upstreamSpace,
  type HttpTransportFailure,
  type OutboundHttpFramedResponse,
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

const makeQuotaPipeline = (framed: Result<OutboundHttpFramedResponse, HttpTransportFailure>) =>
  compose({
    name: 'test:claude-code-capture-quota',
    spaces: [upstreamSpace],
    request: {
      upstream: required,
      model: required,
    },
    response: { 'outbound.http.framed': required },
    stages: [
      claudeCodeCaptureQuotaStage,
      defineTerminal({
        name: 'test:emit-framed',
        response: { 'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>() },
        execute: async () => ({ 'outbound.http.framed': framed }),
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
  test('persists quota snapshot via detach on 2xx ok and 429 error-body responses', async () => {
    expect(claudeCodeCaptureQuotaStage.name).toBe('claude-code:capture-quota');

    const res = await runPipeline(
      makeQuotaPipeline(ok({
        kind: 'ok',
        head: {
          status: 200,
          headers: [
            ['anthropic-ratelimit-unified-status', 'allowed'],
            ['anthropic-ratelimit-unified-5h-utilization', '0.25'],
          ] as HttpHeaders,
        },
        body: { kind: 'none' },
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

    const res429 = await runPipeline(
      makeQuotaPipeline(ok({
        kind: 'error-body',
        head: {
          status: 429,
          headers: [
            ['anthropic-ratelimit-unified-status', 'rejected'],
            ['anthropic-ratelimit-unified-5h-utilization', '1.0'],
          ] as HttpHeaders,
        },
        body: { kind: 'text', text: 'rate limited' },
      })),
      {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(res429.background.length).toBeGreaterThan(0);
    expect(currentState().accounts[0].quotaSnapshot?.data.status).toBe('rejected');
  });

  test('skips detach on headerless 200, 401/500 responses, body-error outcomes, and transport failures', async () => {
    for (const framed of [
      ok<OutboundHttpFramedResponse>({
        kind: 'ok',
        head: { status: 200, headers: [['content-type', 'text/event-stream']] as HttpHeaders },
        body: { kind: 'none' },
      }),
      ok<OutboundHttpFramedResponse>({
        kind: 'error-body',
        head: { status: 401, headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders },
        body: { kind: 'none' },
      }),
      ok<OutboundHttpFramedResponse>({
        kind: 'error-body',
        head: { status: 500, headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders },
        body: { kind: 'none' },
      }),
      ok<OutboundHttpFramedResponse>({
        kind: 'body-error',
        head: { status: 200, headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders },
        error: { kind: 'transport', error: new Error('truncated body') },
      }),
      ok<OutboundHttpFramedResponse>({
        kind: 'body-error',
        head: { status: 429, headers: [['anthropic-ratelimit-unified-status', 'rejected']] as HttpHeaders },
        error: { kind: 'transport', error: new Error('truncated body') },
      }),
      err<HttpTransportFailure>({ kind: 'transport' as const, error: new Error('reset') }),
    ]) {
      const res = await runPipeline(
        makeQuotaPipeline(framed),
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
        kind: 'ok',
        head: {
          status: 200,
          headers: [['anthropic-ratelimit-unified-status', 'allowed']] as HttpHeaders,
        },
        body: { kind: 'none' },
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

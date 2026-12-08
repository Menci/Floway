import { beforeEach, describe, expect, test } from 'vitest';

import { claudeCodeObserveResponseStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/observe-response.ts';
import type { ClaudeCodeAccountCredential, ClaudeCodeUpstreamState } from '../../../../../src/state.ts';
import { required, type HttpHeaders } from '@floway-dev/pipeline';
import { runStepStageContract, stubUpstreamModel, stubUpstreamServices } from '@floway-dev/test-utils';
import {
  defineUpstreamOpSpace,
  toUpstreamSnapshot,
  UPSTREAM_PIPELINE_RESPONSE,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_observe';

const sonnetModel = stubUpstreamModel({
  id: 'claude-sonnet-4-5',
  upstreamModelId: 'claude-sonnet-4-5-20250929',
  endpoints: { anthropicMessages: {} },
  upstreamData: { upstreamModelId: 'claude-sonnet-4-5-20250929' },
});

const activeAccount: ClaudeCodeAccountCredential = {
  accountUuid: 'acc-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: {
    token: 'at_cached',
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    refreshedAt: '2026-01-01T00:00:00Z',
  },
  quotaSnapshot: null,
  usageProbeSnapshot: null,
};

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'CC Observe',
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

beforeEach(() => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount }] });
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

const space = defineUpstreamOpSpace<'anthropicMessages'>();

describe('claudeCodeObserveResponseStage', () => {
  test('passively detects 400 organization disabled sentinel from outcome.error and persists via detach', async () => {
    const upstreamBody = { error: { type: 'invalid_request_error', message: 'This organization has been disabled' } };
    const result = await runStepStageContract({
      space,
      stage: claudeCodeObserveResponseStage,
      requestSpec: { upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        http: { status: 400, statusText: 'Bad Request', headers: [['content-type', 'application/json']] as HttpHeaders },
        outcome: {
          kind: 'error' as const,
          error: {
            status: 400,
            source: 'upstream' as const,
            headers: [['content-type', 'application/json']] as HttpHeaders,
            body: new TextEncoder().encode(JSON.stringify(upstreamBody)),
          },
        },
      }),
    });

    expect(result.response.http?.status).toBe(400);
    expect(result.response.outcome.kind).toBe('error');
    if (result.response.outcome.kind === 'error') {
      expect(JSON.parse(new TextDecoder().decode(result.response.outcome.error.body!))).toEqual(upstreamBody);
    }
    expect(result.background).toHaveLength(1);
    const account = currentState().accounts[0];
    expect(account.state).toBe('refresh_failed');
    expect(account.stateMessage).toMatch(/organization has been disabled/i);
    expect(account.accessToken).toBeNull();
  });

  test('passively detects 403 OAuth banned sentinel from outcome.error and persists via detach', async () => {
    const upstreamBody = {
      error: { type: 'permission_error', message: 'OAuth authentication is currently not allowed for this organization' },
    };
    const result = await runStepStageContract({
      space,
      stage: claudeCodeObserveResponseStage,
      requestSpec: { upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        http: { status: 403, statusText: 'Forbidden', headers: [['content-type', 'application/json']] as HttpHeaders },
        outcome: {
          kind: 'error' as const,
          error: {
            status: 403,
            source: 'upstream' as const,
            body: new TextEncoder().encode(JSON.stringify(upstreamBody)),
          },
        },
      }),
    });

    expect(result.response.http?.status).toBe(403);
    expect(result.background).toHaveLength(1);
    expect(currentState().accounts[0].state).toBe('refresh_failed');
    expect(currentState().accounts[0].stateMessage).toMatch(/oauth authentication is currently not allowed/i);
  });

  test('unrelated 400 passes through without detaching or flipping account state', async () => {
    const result = await runStepStageContract({
      space,
      stage: claudeCodeObserveResponseStage,
      requestSpec: { upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        http: { status: 400, statusText: 'Bad Request', headers: [['content-type', 'application/json']] as HttpHeaders },
        outcome: {
          kind: 'error' as const,
          error: {
            status: 400,
            source: 'upstream' as const,
            body: new TextEncoder().encode(JSON.stringify({ error: { type: 'invalid_request_error', message: 'max_tokens invalid' } })),
          },
        },
      }),
    });

    expect(result.background).toEqual([]);
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('persists anthropic-ratelimit-unified headers on 2xx via detach', async () => {
    const result = await runStepStageContract({
      space,
      stage: claudeCodeObserveResponseStage,
      requestSpec: { upstream: required, model: required },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: { upstream: required, model: required },
      childResponseSpec: { http: required, outcome: required },
      request: {
        upstream: toUpstreamSnapshot(currentRecord),
        model: sonnetModel,
      },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async () => ({
        http: {
          status: 200,
          statusText: 'OK',
          headers: [
            ['anthropic-ratelimit-unified-status', 'allowed'],
            ['anthropic-ratelimit-unified-5h-utilization', '0.25'],
          ] as HttpHeaders,
        },
        outcome: {
          kind: 'error' as const,
          error: { status: 200, source: 'upstream' as const, body: null },
        },
      }),
    });

    expect(result.background).toHaveLength(1);
    expect(currentState().accounts[0].quotaSnapshot?.modelId).toBe('claude-sonnet-4-5-20250929');
    expect(currentState().accounts[0].quotaSnapshot?.data.status).toBe('allowed');
  });
});

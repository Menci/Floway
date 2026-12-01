import { afterEach, expect, test, vi } from 'vitest';

import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { createObserveQuotaStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/observe-quota.ts';
import { createClaudeCodeService, type ClaudeCodeService } from '../../../../../src/service.ts';
import { readClaudeCodeUpstreamState, type ClaudeCodeAccountCredential } from '../../../../../src/state.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModel } from '@floway-dev/test-utils';
import {
  toUpstreamModelSnapshot,
  toUpstreamSnapshot,
  type UpstreamModelSnapshot,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_quota';
const modelId = 'claude-sonnet-4-5-20250929';
const model = toUpstreamModelSnapshot(stubUpstreamModel({
  id: 'claude-sonnet-4-5',
  upstreamModelId: modelId,
  endpoints: { anthropicMessages: {} },
}));

const makeAccount = (): ClaudeCodeAccountCredential => ({
  accountUuid: 'acc-quota-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_secret_quota',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: {
    token: 'at_secret_quota',
    expiresAt: Date.now() + 60 * 60 * 1000,
    refreshedAt: '2026-01-01T00:00:00Z',
  },
  quotaSnapshot: null,
  usageProbeSnapshot: null,
});

const makeRecord = (account: ClaudeCodeAccountCredential): UpstreamRecord => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'Claude Code',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: {
    accounts: [{
      email: null,
      accountUuid: account.accountUuid,
      organizationUuid: null,
      subscriptionType: 'max',
      rateLimitTier: null,
    }],
  },
  state: { accounts: [account] },
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
});

const runQuota = async (service: ClaudeCodeService, http: HttpResponseFact | null) => {
  const canary = createResponseCanary(claudeCodeMessagesFacts);
  const stage = createObserveQuotaStage(service);
  const ending = canary.space.defineStage({
    name: 'test.http',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
      },
    },
    return: { provides: { http: required<HttpResponseFact | null>() } },
    async execute() { return { http }; },
  });

  const pipeline = canary.space.compose('test.observe-quota', {
    entry: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: { http: required<HttpResponseFact | null>() },
    stages: [canary.assert, stage, canary.inject],
    ending,
  });

  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: work => {
      background.push(work);
      void work.catch(() => {});
    },
  });
  const call = host.run(asEntry(pipeline), {
    upstream: toUpstreamSnapshot(makeRecord(makeAccount())),
    model,
  }, { services: createTestUpstreamServices() });
  const answer = await call;
  host.discard(call);
  host.close();
  return { answer, background };
};

afterEach(() => vi.restoreAllMocks());

test('observe-quota detaches persistence on 2xx and 429 with rate-limit headers, logs transitions via worker.log without credentials, and preserves canary', async () => {
  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  let current = makeRecord(makeAccount());
  const metrics: Array<{ name: string; labels: Record<string, unknown>; value: number }> = [];
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async (_id, name, labels, value) => { metrics.push({ name, labels, value }); },
    upstreams: {
      getById: async () => ({ ...current, version: 1 }),
      saveState: async (_id, mutate) => { current = { ...current, state: mutate(current.state, 1) }; },
    },
  };
  const service = createClaudeCodeService(() => repo);

  const http: HttpResponseFact = {
    status: 200,
    statusText: 'OK',
    headers: [
      ['anthropic-ratelimit-unified-status', 'allowed'],
      ['anthropic-ratelimit-unified-5h-utilization', '0.15'],
    ],
    body: null,
  };
  const { answer, background } = await runQuota(service, http);
  expect(answer).toEqual({ http });
  expect(background).toHaveLength(1);
  await Promise.all(background);

  expect(readClaudeCodeUpstreamState(current.state).accounts[0].quotaSnapshot).toMatchObject({
    modelId,
    data: { status: 'allowed' },
  });
  expect(metrics).toEqual([{ name: 'quota.utilization', labels: { quota: 'five_hour' }, value: 15 }]);
  expect(infoSpy).not.toHaveBeenCalled();

  const logged = logSpy.mock.calls.flat().map(part => String(part)).join(' ');
  expect(logged).toContain('claude-code.anthropicMessages.observe-quota');
  expect(logged).toContain('claude_code_quota_state_transition');
  expect(logged).not.toContain('rt_secret_quota');
  expect(logged).not.toContain('at_secret_quota');

  // Skips non-2xx/429 and empty ratelimit responses.
  const skipped401 = await runQuota(service, { status: 401, statusText: 'Unauthorized', headers: http.headers, body: null });
  expect(skipped401.background).toHaveLength(0);
  const skippedEmpty = await runQuota(service, { status: 200, statusText: 'OK', headers: [], body: null });
  expect(skippedEmpty.background).toHaveLength(0);
  const skippedNull = await runQuota(service, null);
  expect(skippedNull.background).toHaveLength(0);
});

test('observe-quota logs detached failures without credentials while preserving client delivery, canary, and original error identity', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const failure = new Error('quota DB write rejected');
  const service: ClaudeCodeService = {
    authorize: async () => { throw new Error('unused'); },
    refreshAfterUnauthorized: async () => { throw new Error('unused'); },
    persistQuota: async () => { throw failure; },
    persistSentinel: async () => {},
  };

  const http: HttpResponseFact = {
    status: 429,
    statusText: 'Too Many Requests',
    headers: [['anthropic-ratelimit-unified-status', 'rejected']],
    body: null,
  };
  const { answer, background } = await runQuota(service, http);
  expect(answer).toEqual({ http });
  expect(background).toHaveLength(1);
  await expect(background[0]).rejects.toBe(failure);

  expect(warn).toHaveBeenCalledTimes(1);
  const logged = warn.mock.calls.flat().map(part => String(part)).join(' ');
  expect(logged).toContain('claude-code.anthropicMessages.observe-quota');
  expect(logged).toContain('claude_code_quota_persist_failed');
  expect(logged).toContain(failure.message);
  expect(logged).not.toContain('rt_secret_quota');
  expect(logged).not.toContain('at_secret_quota');
});

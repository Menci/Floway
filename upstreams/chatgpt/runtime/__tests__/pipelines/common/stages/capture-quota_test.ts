import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { chatgptCaptureQuotaStage } from '../../../../src/pipelines/common/stages/capture-quota.ts';
import type {
  ChatGPTAccountCredential,
  ChatGPTQuotaSnapshotEntryMap,
  ChatGPTUpstreamState,
} from '../../../../src/state.ts';
import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from '../../../upstream-state-repo.ts';
import {
  compose,
  defineTerminal,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  abortedError,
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
import { stubUpstreamServices } from '@floway-dev/upstream/testing';

const upstreamId = 'up_chatgpt_quota';

const activeAccount: ChatGPTAccountCredential = {
  chatgptAccountId: 'acc',
  refresh_token: 'rt_v1',
  state: 'active',
  state_updated_at: '2026-01-01T00:00:00Z',
  openaiDeviceId: '11111111-2222-4333-8444-555555555555',
  accessToken: null,
  quotaSnapshot: null,
};

const makeRecord = (state: ChatGPTUpstreamState): UpstreamRecord & { version: number } => ({
  id: upstreamId,
  kind: 'chatgpt',
  name: 'ChatGPT Quota',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' }] },
  state,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

const makeQuotaPipeline = (response: ProtocolOperationResult<'alphaSearch'>) =>
  compose({
    name: 'test:chatgpt-capture-quota',
    spaces: [upstreamSpace, protocolOpSpaces.alphaSearch],
    request: { upstream: required },
    response: { response: required },
    stages: [
      chatgptCaptureQuotaStage,
      defineTerminal({
        name: 'test:emit-response',
        response: { response: required<ProtocolOperationResult<'alphaSearch'>>() },
        execute: async () => ({ response }),
      }),
    ],
  });

let currentRecord: UpstreamRecord & { version: number };
let repoStub: UpstreamStateRepoStub;
let runtimeRepo: UpstreamRuntimeRepo;

const currentState = (): ChatGPTUpstreamState => currentRecord.state as ChatGPTUpstreamState;

const seedAccount = (overrides: Partial<ChatGPTAccountCredential> = {}): void => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount, ...overrides }] });
};

beforeEach(() => {
  seedAccount();
  repoStub = createUpstreamStateRepoStub(() => currentRecord, state => {
    currentRecord = { ...currentRecord, state: state as ChatGPTUpstreamState };
  });
  runtimeRepo = { recordUpstreamMetric: async () => {}, upstreams: repoStub };
});

afterEach(() => vi.restoreAllMocks());

describe('chatgptCaptureQuotaStage', () => {
  test('persists x-codex-* quota snapshot via detach on 2xx ok and 429 error responses', async () => {
    await runPipeline(
      makeQuotaPipeline(operationOk({
        status: 200,
        headers: [
          ['x-codex-active-limit', 'premium'],
          ['x-codex-primary-used-percent', '42'],
          ['x-codex-primary-window-minutes', '300'],
          ['x-codex-primary-reset-after-seconds', '18000'],
        ] as HttpHeaders,
      }, { kind: 'none' })),
      { upstream: toUpstreamSnapshot(currentRecord) },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(currentState().accounts[0].quotaSnapshot?.premium.data.primary_used_percent).toBe(42);

    await runPipeline(
      makeQuotaPipeline(rawError(
        {
          status: 429,
          headers: [
            ['x-codex-active-limit', 'premium'],
            ['x-codex-primary-used-percent', '100'],
            ['x-codex-primary-window-minutes', '300'],
            ['x-codex-primary-reset-after-seconds', '18000'],
          ] as HttpHeaders,
        },
        { kind: 'text', text: 'rate limited' },
      )),
      { upstream: toUpstreamSnapshot(currentRecord) },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(currentState().accounts[0].quotaSnapshot?.premium.data.primary_used_percent).toBe(100);
  });

  test('skips detach on headerless 200, 401/500 responses, transport failures, and aborts (Q4)', async () => {
    const existingQuota: ChatGPTQuotaSnapshotEntryMap = {
      premium: {
        fetchedAt: 1,
        data: { observed_at: '2026-01-01T00:00:00Z', active_limit: 'premium', primary_used_percent: 42 },
      },
    };
    seedAccount({ quotaSnapshot: existingQuota });

    for (const outcome of [
      operationOk({ status: 200, headers: [['content-type', 'application/json']] as HttpHeaders }, { kind: 'none' as const }),
      rawError({ status: 401, headers: [['x-codex-primary-used-percent', '90']] as HttpHeaders }, { kind: 'none' }),
      rawError({ status: 500, headers: [['x-codex-primary-used-percent', '90']] as HttpHeaders }, { kind: 'none' }),
      transportError(
        new Error('truncated body'),
        { status: 200, headers: [['x-codex-primary-used-percent', '90']] as HttpHeaders },
      ),
      transportError(
        new Error('truncated body'),
        { status: 429, headers: [['x-codex-primary-used-percent', '100']] as HttpHeaders },
      ),
      transportError(new Error('reset')),
      abortedError(),
    ]) {
      const res = await runPipeline(
        makeQuotaPipeline(outcome),
        { upstream: toUpstreamSnapshot(currentRecord) },
        stubUpstreamServices({ repo: runtimeRepo }),
      );
      expect(res.background).toHaveLength(0);
    }

    expect(repoStub.saveState).not.toHaveBeenCalled();
    expect(currentState().accounts[0].quotaSnapshot).toEqual(existingQuota);
  });

  test('catches detached quota persistence failure and logs via log.warn', async () => {
    repoStub.saveState.mockRejectedValueOnce(new Error('D1 busy'));

    const res = await runPipeline(
      makeQuotaPipeline(operationOk({
        status: 200,
        headers: [['x-codex-primary-used-percent', '15']] as HttpHeaders,
      }, { kind: 'none' })),
      { upstream: toUpstreamSnapshot(currentRecord) },
      stubUpstreamServices({ repo: runtimeRepo }),
    );

    expect(res.background.every(entry => entry.status === 'fulfilled')).toBe(true);
    expect(res.logs.some(entry => entry.level === 'warn' && entry.message.includes('quota'))).toBe(true);
  });
});

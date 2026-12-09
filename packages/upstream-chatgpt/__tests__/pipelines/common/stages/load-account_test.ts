import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ChatGPTActiveAccount } from '../../../../src/pipelines/common/lib/codex-request.ts';
import { chatgptLoadAccountStages } from '../../../../src/pipelines/common/stages/load-account.ts';
import { chatgptOpSpaces } from '../../../../src/pipelines/space.ts';
import type {
  ChatGPTAccountCredential,
  ChatGPTUpstreamState,
} from '../../../../src/state.ts';
import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from '../../../upstream-state-repo.ts';
import { err, ok, optional, required } from '@floway-dev/pipeline';
import {
  runStepStageContract,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const upstreamId = 'up_chatgpt_load';
const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;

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
  name: 'ChatGPT Load',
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

const requestSpec = {
  upstream: required,
} as const;

const childRequestSpec = {
  upstream: required,
  'chatgpt.account': required,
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
let repoStub: UpstreamStateRepoStub;
let runtimeRepo: UpstreamRuntimeRepo;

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

describe('chatgptLoadAccountStages', () => {
  test('reads state once and forwards active account identity and credential', async () => {
    let observedAccount: ChatGPTActiveAccount | undefined;

    const result = await runStepStageContract({
      space: chatgptOpSpaces.alphaSearch,
      stage: chatgptLoadAccountStages.alphaSearch,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: { upstream: toUpstreamSnapshot(currentRecord) },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: async childReq => {
        observedAccount = childReq['chatgpt.account'];
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({ kind: 'text', text: 'ok' }),
        };
      },
    });

    expect(repoStub.getById).toHaveBeenCalledTimes(1);
    expect(observedAccount).toEqual({
      identity: { email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' },
      account: activeAccount,
    });
    expect(result.response.response).toEqual(ok({ kind: 'text', text: 'ok' }));
  });

  test('short-circuits pre-aborted callers before DB read', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled', 'AbortError');
    controller.abort(reason);
    const nextSpy = vi.fn();

    const result = await runStepStageContract({
      space: chatgptOpSpaces.alphaSearch,
      stage: chatgptLoadAccountStages.alphaSearch,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      signal: controller.signal,
      request: { upstream: toUpstreamSnapshot(currentRecord) },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });

    expect(repoStub.getById).not.toHaveBeenCalled();
    expect(nextSpy).not.toHaveBeenCalled();
    expect(result.response['outbound.http.head']).toEqual(err({ kind: 'aborted', reason }));
    expect(result.response.response).toEqual(err({ kind: 'aborted', reason }));
  });

  test('rejects inactive, expired access-only, and missing access-only credentials with synthetic 503', async () => {
    seedAccount({ state: 'session_terminated' });
    const nextSpy = vi.fn();
    const inactive = await runStepStageContract({
      space: chatgptOpSpaces.alphaSearch,
      stage: chatgptLoadAccountStages.alphaSearch,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: { upstream: toUpstreamSnapshot(currentRecord) },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });
    expect(nextSpy).not.toHaveBeenCalled();
    expect(inactive.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(inactive.response['outbound.http.head']).toEqual(ok({ status: 503, headers: [] }));
    expect(inactive.response.response).toEqual(err({
      kind: 'protocol',
      error: {
        error: {
          type: 'chatgpt_upstream_unavailable',
          message: 'ChatGPT upstream is session_terminated',
        },
      },
    }));

    seedAccount({
      refresh_token: null,
      accessToken: { token: 'at_expired', expiresAt: Date.now() - 1000, refreshedAt: 'now' },
    });
    const expiredAccessOnly = await runStepStageContract({
      space: chatgptOpSpaces.alphaSearch,
      stage: chatgptLoadAccountStages.alphaSearch,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: { upstream: toUpstreamSnapshot(currentRecord) },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });
    expect(nextSpy).not.toHaveBeenCalled();
    expect(expiredAccessOnly.response['outbound.http.head']).toEqual(ok({ status: 503, headers: [] }));
    expect(expiredAccessOnly.response.response).toEqual(err({
      kind: 'protocol',
      error: {
        error: {
          type: 'chatgpt_upstream_unavailable',
          message: 'ChatGPT access token has expired and cannot be refreshed; re-import the credential',
        },
      },
    }));

    seedAccount({ refresh_token: null, accessToken: null });
    const missingAccessOnly = await runStepStageContract({
      space: chatgptOpSpaces.alphaSearch,
      stage: chatgptLoadAccountStages.alphaSearch,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec,
      allowShortCircuit: true,
      request: { upstream: toUpstreamSnapshot(currentRecord) },
      services: stubUpstreamServices({ repo: runtimeRepo }),
      next: nextSpy,
    });
    expect(nextSpy).not.toHaveBeenCalled();
    expect(missingAccessOnly.response.response).toEqual(err({
      kind: 'protocol',
      error: {
        error: {
          type: 'chatgpt_upstream_unavailable',
          message: 'ChatGPT access-only credential has no usable access token; re-import the credential',
        },
      },
    }));
  });
});

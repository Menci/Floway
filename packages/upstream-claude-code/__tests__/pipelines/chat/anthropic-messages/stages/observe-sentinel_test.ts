import { afterEach, expect, test, vi } from 'vitest';

import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { createObserveSentinelStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/observe-sentinel.ts';
import { createClaudeCodeService, type ClaudeCodeService } from '../../../../../src/service.ts';
import { readClaudeCodeUpstreamState, type ClaudeCodeAccountCredential } from '../../../../../src/state.ts';
import { HttpTransportError, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required, type Result } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamOutcome,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_sentinel';

const makeAccount = (): ClaudeCodeAccountCredential => ({
  accountUuid: 'acc-sentinel-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_secret_sentinel',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: {
    token: 'at_secret_sentinel',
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

const runSentinel = async (options: {
  service: ClaudeCodeService;
  status: number;
  outcome?: UpstreamOutcome<'anthropicMessages'>;
  items?: (signal: AbortSignal) => AsyncGenerator<Result<Uint8Array, HttpStreamError>, void, unknown>;
  controller?: AbortController;
  onBeforeStreamRead?: () => void;
}) => {
  const canary = createResponseCanary(claudeCodeMessagesFacts);
  const stage = createObserveSentinelStage(options.service);
  const ending = canary.space.defineStage({
    name: 'test.http',
    request: { needs: { upstream: required<UpstreamSnapshot>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
    async execute(_facts, scope) {
      const body = options.items === undefined
        ? null
        : scope.createStream(producer => options.items!(producer.signal));
      return {
        http: { status: options.status, statusText: '', headers: [], body },
        ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
      };
    },
  });

  const pipeline = canary.space.compose('test.observe-sentinel', {
    entry: { upstream: required<UpstreamSnapshot>() },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: optional<UpstreamOutcome<'anthropicMessages'>>(),
    },
    stages: [canary.assert, stage, canary.inject],
    ending,
  });

  const controller = options.controller ?? new AbortController();
  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: controller.signal,
    waitUntil: work => {
      background.push(work);
      void work.catch(() => {});
    },
  });

  const call = host.run(
    asEntry(pipeline),
    { upstream: toUpstreamSnapshot(makeRecord(makeAccount())) },
    { services: createTestUpstreamServices() },
  );
  const answer = await call;
  options.onBeforeStreamRead?.();
  const chunks: Result<Uint8Array, HttpStreamError>[] = [];
  const responseBody = answer.http?.body ?? null;
  if (responseBody !== null && !(responseBody instanceof Uint8Array)) {
    for await (const item of host.read(responseBody)) chunks.push(item);
  }
  host.discard(call);
  host.close();
  return { answer, chunks, background };
};

afterEach(() => vi.restoreAllMocks());

test('observe-sentinel passively wraps 400/403 bodies, persists sentinel via detach, logs through worker.log without credentials, and preserves canary', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  let current = makeRecord(makeAccount());
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...current, version: 1 }),
      saveState: async (_id, mutate) => {
        current = { ...current, state: mutate(current.state, 1) };
      },
    },
  };
  const service = createClaudeCodeService(() => repo);
  const body = new TextEncoder().encode(JSON.stringify({
    error: { type: 'invalid_request_error', message: 'This organization has been disabled.' },
  }));

  const { chunks, background } = await runSentinel({
    service,
    status: 400,
    async *items() {
      yield { ok: true, value: body.subarray(0, 15) };
      yield { ok: true, value: body.subarray(15) };
    },
  });

  expect(chunks.every(item => item.ok)).toBe(true);
  await Promise.all(background);

  const account = readClaudeCodeUpstreamState(current.state).accounts[0];
  expect(account.state).toBe('refresh_failed');
  expect(account.accessToken).toBeNull();
  expect(info).not.toHaveBeenCalled();

  const logged = warn.mock.calls.flat().map(part => String(part)).join(' ');
  expect(logged).toContain('claude-code.anthropicMessages.observe-sentinel');
  expect(logged).toContain('claude_code_terminal_sentinel_detected');
  expect(logged).toContain('claude_code_account_state_flip');
  expect(logged).not.toContain('rt_secret_sentinel');
  expect(logged).not.toContain('at_secret_sentinel');
});

test('observe-sentinel logs detached persistence failure without leaking credentials while preserving client delivery, canary, and original error identity', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const failure = new Error('D1 write failed');
  const service: ClaudeCodeService = {
    authorize: async () => { throw new Error('unused'); },
    refreshAfterUnauthorized: async () => { throw new Error('unused'); },
    persistQuota: async () => {},
    persistSentinel: async () => { throw failure; },
  };
  const body = new TextEncoder().encode(JSON.stringify({
    error: { type: 'permission_error', message: 'OAuth authentication is currently not allowed.' },
  }));

  const { chunks, background } = await runSentinel({
    service,
    status: 403,
    async *items() {
      yield { ok: true, value: body };
    },
  });

  expect(chunks).toEqual([{ ok: true, value: body }]);
  expect(background).toHaveLength(1);
  await expect(background[0]).rejects.toBe(failure);

  const logged = warn.mock.calls.flat().map(part => String(part)).join(' ');
  expect(logged).toContain('claude-code.anthropicMessages.observe-sentinel');
  expect(logged).toContain('claude_code_terminal_sentinel_persist_failed');
  expect(logged).toContain(failure.message);
  expect(logged).not.toContain('rt_secret_sentinel');
  expect(logged).not.toContain('at_secret_sentinel');
});

test('observe-sentinel does not log a warning when the 400/403 stream ends due to client abort, but logs non-aborted read errors', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const service: ClaudeCodeService = {
    authorize: async () => { throw new Error('unused'); },
    refreshAfterUnauthorized: async () => { throw new Error('unused'); },
    persistQuota: async () => {},
    persistSentinel: async () => { throw new Error('must not persist'); },
  };

  const controller = new AbortController();
  const abortRun = await runSentinel({
    service,
    status: 403,
    controller,
    async *items(signal) {
      controller.abort(new Error('client cancelled'));
      yield { ok: false, error: { kind: 'abort', cause: signal.reason } };
    },
  });
  expect(abortRun.chunks).toHaveLength(1);
  expect(abortRun.chunks[0]?.ok).toBe(false);
  expect(abortRun.background).toHaveLength(0);
  expect(warn).not.toHaveBeenCalled();

  const transportError = new HttpTransportError(new Error('upstream reset'));
  const transportRun = await runSentinel({
    service,
    status: 400,
    async *items() {
      yield { ok: false, error: { kind: 'transport', cause: transportError } };
    },
  });
  expect(transportRun.chunks).toEqual([{ ok: false, error: { kind: 'transport', cause: transportError } }]);
  expect(transportRun.background).toHaveLength(0);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls.flat().map(part => String(part)).join(' ')).toContain('claude_code_terminal_sentinel_body_read_failed');
});

test('observe-sentinel ignores responses that already carry a settled outcome', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const service: ClaudeCodeService = {
    authorize: async () => { throw new Error('unused'); },
    refreshAfterUnauthorized: async () => { throw new Error('unused'); },
    persistQuota: async () => {},
    persistSentinel: async () => { throw new Error('must not persist'); },
  };

  const { background } = await runSentinel({
    service,
    status: 400,
    outcome: { kind: 'error', source: 'local', error: { type: 'error', error: { type: 'invalid_request_error', message: 'local' } } },
  });
  expect(background).toHaveLength(0);
  expect(warn).not.toHaveBeenCalled();
});

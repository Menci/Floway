import { afterEach, expect, test, vi } from 'vitest';

import * as rootExports from '../src/index.ts';
import {
  claudeCodeUpstreamModule,
  createClaudeCodePlugin,
  readClaudeCodeUpstreamState,
  type ClaudeCodeAccountCredential,
} from '../src/index.ts';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import { sseResponse, stubUpstreamModel } from '@floway-dev/test-utils';
import {
  initUpstreamRuntimeRepo,
  toUpstreamModelSnapshot,
  toUpstreamSnapshot,
  type Fetcher,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const upstreamId = 'up_claude_code';
const modelId = 'claude-sonnet-4-5-20250929';

const makeAccount = (token = 'at_cached', overrides: Partial<ClaudeCodeAccountCredential> = {}): ClaudeCodeAccountCredential => ({
  accountUuid: 'acc-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: {
    token,
    expiresAt: Date.now() + 60 * 60 * 1000,
    refreshedAt: '2026-01-01T00:00:00Z',
  },
  quotaSnapshot: null,
  usageProbeSnapshot: null,
  ...overrides,
} as ClaudeCodeAccountCredential);

const makeRecord = (account: ClaudeCodeAccountCredential, overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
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
      email: 'user@example.com',
      accountUuid: account.accountUuid,
      organizationUuid: null,
      subscriptionType: 'max',
      rateLimitTier: 'default_claude_max_5x',
    }],
  },
  state: { accounts: [account] },
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
  ...overrides,
});

const createIsolatedRepo = (account: ClaudeCodeAccountCredential) => {
  let current = makeRecord(account);
  const metrics: Array<{ name: string; labels: Record<string, unknown>; value: number }> = [];
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async (_id, name, labels, value) => {
      metrics.push({ name, labels, value });
    },
    upstreams: {
      getById: async () => ({ ...current, version: 1 }),
      saveState: async (_id, mutate) => {
        current = { ...current, state: mutate(current.state, 1) };
      },
    },
  };
  return {
    repo,
    record: () => current,
    account: () => readClaudeCodeUpstreamState(current.state).accounts[0],
    metrics,
  };
};

afterEach(() => vi.restoreAllMocks());

test('package root exposes opaque plugin factory without leaking internal pipeline or service factories', () => {
  expect('createClaudeCodePlugin' in rootExports).toBe(true);
  expect('claudeCodeUpstreamModule' in rootExports).toBe(true);
  expect('createClaudeCodePipelines' in rootExports).toBe(false);
  expect('createClaudeCodeService' in rootExports).toBe(false);
  expect('claudeCodePipelines' in rootExports).toBe(false);
  expect('ensureClaudeCodeAccessTokenInternal' in rootExports).toBe(false);
  expect('createClaudeCodeInFlightEnsures' in rootExports).toBe(false);
});

test('createClaudeCodePlugin binds isolated repo for models, data-plane pipeline, and scheduled task without touching global repo', async () => {
  initUpstreamRuntimeRepo(() => {
    throw new Error('Global upstream runtime repo must not be accessed when plugin repo is bound');
  });

  const isolated = createIsolatedRepo(makeAccount('at_isolated'));
  const plugin = createClaudeCodePlugin({ repo: isolated.repo });
  expect(plugin.kind).toBe('claude-code');
  expect(plugin.defaultFlags['strip-billing-attribution']).toBe(false);
  expect(Object.keys(plugin.pipelines)).toEqual(['anthropicMessages']);

  const models = await plugin.getModels(isolated.record(), async (url, init) => {
    expect(url).toBe('https://api.anthropic.com/v1/models?limit=100');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer at_isolated');
    return Response.json({
      data: [{ id: modelId, display_name: 'Claude Sonnet 4.5', max_input_tokens: 200_000 }],
    });
  });
  expect(models).toHaveLength(1);
  expect(models[0]).toMatchObject({ id: 'claude-sonnet-4-5', upstreamModelId: modelId });

  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: work => { background.push(work); },
  });
  const call = host.run(asEntry(plugin.pipelines.anthropicMessages!), {
    'http.headers': [],
    upstream: toUpstreamSnapshot(isolated.record()),
    model: toUpstreamModelSnapshot(models[0]!),
    payload: { model: models[0]!.id, messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 },
  }, {
    services: {
      fetcher: async () => async (_url, init) => {
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer at_isolated');
        return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n', 200, {
          'anthropic-ratelimit-unified-status': 'allowed',
          'anthropic-ratelimit-unified-5h-utilization': '0.12',
        });
      },
    },
  });
  const answer = await call;
  expect(answer.outcome.kind).toBe('stream');
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream');
  for await (const item of host.read(answer.outcome.stream)) {
    expect(item.ok).toBe(true);
  }
  host.discard(call);
  host.close();
  await Promise.all(background);

  expect(isolated.account().quotaSnapshot?.data.status).toBe('allowed');
  expect(isolated.metrics).toEqual([
    { name: 'quota.utilization', labels: { quota: 'five_hour' }, value: 12 },
  ]);

  const scheduledRepo = createIsolatedRepo(makeAccount('at_scheduled'));
  const scheduledPlugin = createClaudeCodePlugin({ repo: scheduledRepo.repo });
  const scheduledRecord = makeRecord(makeAccount('at_scheduled'), { usageRefreshIntervalMinutes: 5 });
  await scheduledPlugin.runScheduledTask(scheduledRecord, {
    fetcher: async () => async url => {
      expect(url).toBe('https://api.anthropic.com/api/oauth/usage');
      return Response.json({ five_hour: { utilization: 34 } });
    },
  });
  expect(scheduledRepo.account().usageProbeSnapshot?.data).toEqual({ five_hour: { utilization: 34 } });
  expect(scheduledRepo.metrics).toEqual([
    { name: 'quota.utilization', labels: { quota: 'five_hour' }, value: 34 },
  ]);
});

test('runScheduledTask validates Claude Code record kind and config', async () => {
  const isolated = createIsolatedRepo(makeAccount('at_check'));
  const plugin = createClaudeCodePlugin({ repo: isolated.repo });
  const wrongKind: UpstreamRecord = { ...isolated.record(), kind: 'custom' };
  await expect(plugin.runScheduledTask(wrongKind, { fetcher: async () => null }))
    .rejects.toThrow("Expected upstream kind 'claude-code', got 'custom'");

  const invalidConfig: UpstreamRecord = { ...isolated.record(), config: { accounts: [] } };
  await expect(plugin.runScheduledTask(invalidConfig, { fetcher: async () => null }))
    .rejects.toThrow('ClaudeCodeUpstreamConfig.accounts must hold exactly one account');
});

test('createClaudeCodePlugin resolves runtime repo lazily per request without pinning the first request repo', async () => {
  // Boot-time construction must not touch getUpstreamRuntimeRepo() eagerly.
  initUpstreamRuntimeRepo(() => {
    throw new Error('Repo not ready during boot');
  });
  const plugin = createClaudeCodePlugin();

  const repoOne = createIsolatedRepo(makeAccount('at_request_one'));
  const repoTwo = createIsolatedRepo(makeAccount('at_request_two'));
  let activeRepo: UpstreamRuntimeRepo = repoOne.repo;
  initUpstreamRuntimeRepo(() => activeRepo);

  const model = toUpstreamModelSnapshot(stubUpstreamModel({
    id: 'claude-sonnet-4-5',
    upstreamModelId: modelId,
    endpoints: { anthropicMessages: {} },
  }));

  const runOnce = async (expectedToken: string) => {
    const observedAuth: string[] = [];
    const fetcher: Fetcher = async (_url, init) => {
      observedAuth.push(new Headers(init.headers).get('authorization') ?? '');
      return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    };
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(asEntry(plugin.pipelines.anthropicMessages!), {
      'http.headers': [],
      upstream: toUpstreamSnapshot(repoOne.record()),
      model,
      payload: { model: model.id, messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 },
    }, {
      services: { fetcher: async () => fetcher },
    });
    const answer = await call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected stream');
    for await (const item of host.read(answer.outcome.stream)) expect(item.ok).toBe(true);
    host.discard(call);
    host.close();
    expect(observedAuth).toEqual([`Bearer ${expectedToken}`]);
  };

  await runOnce('at_request_one');
  activeRepo = repoTwo.repo;
  await runOnce('at_request_two');

  const models = await claudeCodeUpstreamModule.getModels(repoTwo.record(), async (_url, init) => {
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer at_request_two');
    return Response.json({ data: [{ id: modelId, display_name: 'Claude Sonnet 4.5', max_input_tokens: 200_000 }] });
  });
  expect(models).toHaveLength(1);
});

test('two isolated createClaudeCodePlugin instances with the same upstreamId do not share in-flight OAuth refreshes', async () => {
  initUpstreamRuntimeRepo(() => {
    throw new Error('Global upstream runtime repo must not be accessed');
  });

  const repoA = createIsolatedRepo(makeAccount('at_unused', { accessToken: null, refreshToken: 'rt_plugin_a' }));
  const repoB = createIsolatedRepo(makeAccount('at_unused', { accessToken: null, refreshToken: 'rt_plugin_b' }));
  const pluginA = createClaudeCodePlugin({ repo: repoA.repo });
  const pluginB = createClaudeCodePlugin({ repo: repoB.repo });

  const model = toUpstreamModelSnapshot(stubUpstreamModel({
    id: 'claude-sonnet-4-5',
    upstreamModelId: modelId,
    endpoints: { anthropicMessages: {} },
  }));

  const gateA = Promise.withResolvers<void>();
  const startedA = Promise.withResolvers<void>();
  const oauthCalls: string[] = [];
  const authHeadersA: string[] = [];
  const authHeadersB: string[] = [];

  const fetcherA: Fetcher = async (url, init) => {
    if (url === 'https://platform.claude.com/v1/oauth/token') {
      oauthCalls.push('A');
      startedA.resolve();
      await gateA.promise;
      return Response.json({ access_token: 'at_minted_a', refresh_token: 'rt_plugin_a_v2', expires_in: 3600, scope: 'user:inference' });
    }
    authHeadersA.push(new Headers(init.headers).get('authorization') ?? '');
    return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  };

  const fetcherB: Fetcher = async (url, init) => {
    if (url === 'https://platform.claude.com/v1/oauth/token') {
      oauthCalls.push('B');
      return Response.json({ access_token: 'at_minted_b', refresh_token: 'rt_plugin_b_v2', expires_in: 3600, scope: 'user:inference' });
    }
    authHeadersB.push(new Headers(init.headers).get('authorization') ?? '');
    return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  };

  const runPlugin = async (plugin: ReturnType<typeof createClaudeCodePlugin>, rec: UpstreamRecord, fetcher: Fetcher) => {
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(asEntry(plugin.pipelines.anthropicMessages!), {
      'http.headers': [],
      upstream: toUpstreamSnapshot(rec),
      model,
      payload: { model: model.id, messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 },
    }, { services: { fetcher: async () => fetcher } });
    const answer = await call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected stream');
    for await (const item of host.read(answer.outcome.stream)) expect(item.ok).toBe(true);
    host.discard(call);
    host.close();
  };

  const pendingA = runPlugin(pluginA, repoA.record(), fetcherA);
  await startedA.promise;
  // Plugin B starts and completes while Plugin A's OAuth refresh is still in flight.
  await runPlugin(pluginB, repoB.record(), fetcherB);
  gateA.resolve();
  await pendingA;

  expect(oauthCalls).toEqual(['A', 'B']);
  expect(authHeadersA).toEqual(['Bearer at_minted_a']);
  expect(authHeadersB).toEqual(['Bearer at_minted_b']);
  expect(repoA.account().refreshToken).toBe('rt_plugin_a_v2');
  expect(repoB.account().refreshToken).toBe('rt_plugin_b_v2');
});

test('data-plane caller coalescing onto a catalog-started refresh upgrades logging to scope.log without console.info bleed', async () => {
  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

  const isolated = createIsolatedRepo(makeAccount('at_unused', { accessToken: null, refreshToken: 'rt_shared_v1' }));
  const plugin = createClaudeCodePlugin({ repo: isolated.repo });
  const releaseOAuth = Promise.withResolvers<void>();
  const oauthStarted = Promise.withResolvers<void>();
  let oauthCalls = 0;

  const sharedFetcher: Fetcher = async url => {
    if (url === 'https://platform.claude.com/v1/oauth/token') {
      oauthCalls += 1;
      oauthStarted.resolve();
      await releaseOAuth.promise;
      return Response.json({ access_token: 'at_shared_v2', refresh_token: 'rt_shared_v2', expires_in: 3600, scope: 'user:inference' });
    }
    if (url.includes('/v1/models')) {
      return Response.json({ data: [{ id: modelId, display_name: 'Claude Sonnet 4.5', max_input_tokens: 200_000 }] });
    }
    return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  };

  const model = toUpstreamModelSnapshot(stubUpstreamModel({
    id: 'claude-sonnet-4-5',
    upstreamModelId: modelId,
    endpoints: { anthropicMessages: {} },
  }));

  const modelsPromise = plugin.getModels(isolated.record(), sharedFetcher);
  await oauthStarted.promise;

  const dataPlaneFetcherCalled = Promise.withResolvers<void>();
  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(asEntry(plugin.pipelines.anthropicMessages!), {
    'http.headers': [],
    upstream: toUpstreamSnapshot(isolated.record()),
    model,
    payload: { model: model.id, messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 },
  }, {
    services: {
      fetcher: async () => {
        dataPlaneFetcherCalled.resolve();
        return sharedFetcher;
      },
    },
  });

  // `service.authorize` awaits `services.fetcher` immediately before calling
  // `ensureClaudeCodeAccessTokenInternal`, which attaches `scope.log` synchronously.
  await dataPlaneFetcherCalled.promise;
  await Promise.resolve();
  releaseOAuth.resolve();

  const [models, answer] = await Promise.all([modelsPromise, call]);
  expect(models).toHaveLength(1);
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream');
  for await (const item of host.read(answer.outcome.stream)) expect(item.ok).toBe(true);
  host.discard(call);
  host.close();

  expect(oauthCalls).toBe(1);
  expect(infoSpy).not.toHaveBeenCalled();
  const logged = logSpy.mock.calls.flat().map(part => String(part)).join(' ');
  expect(logged).toContain('claude-code.anthropicMessages.authorize-and-retry');
  expect(logged).toContain('claude_code_refresh_token_rotated');
  expect(logged).not.toContain('rt_shared_v2');
  expect(logged).not.toContain('at_shared_v2');
});

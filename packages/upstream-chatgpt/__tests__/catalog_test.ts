import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from './upstream-state-repo.ts';
import * as rootExports from '../src/index.ts';
import { chatgptUpstreamModule, createChatGPTPlugin } from '../src/index.ts';
import type { ChatGPTAccessTokenEntry, ChatGPTUpstreamState } from '../src/state.ts';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import { createTestUpstreamServices, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import { directFetcher, initUpstreamRuntimeRepo, toUpstreamSnapshot, type UpstreamRecord, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;
const freshAccessToken: ChatGPTAccessTokenEntry = { token: 'at', expiresAt: farFutureMs, refreshedAt: 'now' };

const baseRecord: UpstreamRecord = {
  id: 'up_chatgpt',
  kind: 'chatgpt',
  name: 'ChatGPT Plus',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-05T00:00:00.000Z',
  updatedAt: '2026-06-05T00:00:00.000Z',
  config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' }] },
  state: {
    accounts: [{
      chatgptAccountId: 'acc',
      refresh_token: 'rt_v1',
      state: 'active',
      state_updated_at: '2026-01-01T00:00:00Z',
      openaiDeviceId: '11111111-2222-4333-8444-555555555555',
      accessToken: null,
      quotaSnapshot: null,
    }],
  },
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

const recordWithAccessToken = (entry: ChatGPTAccessTokenEntry = freshAccessToken): UpstreamRecord => ({
  ...baseRecord,
  state: {
    accounts: [{
      chatgptAccountId: 'acc',
      refresh_token: 'rt_v1',
      state: 'active',
      state_updated_at: '2026-01-01T00:00:00Z',
      openaiDeviceId: '11111111-2222-4333-8444-555555555555',
      accessToken: entry,
      quotaSnapshot: null,
    }],
  },
});

const modelsResponse = (): Response => new Response(JSON.stringify({
  models: [
    { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', context_window: 272000, max_context_window: 1000000, use_responses_lite: false },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', context_window: 272000, max_context_window: 1000000, use_responses_lite: true },
  ],
}), { status: 200, headers: new Headers({ 'content-type': 'application/json' }) });

const idToken = (planType = 'plus'): string => [
  Buffer.from('{}').toString('base64url'),
  Buffer.from(JSON.stringify({
    email: 'a@b.com',
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acc',
      chatgpt_user_id: 'usr',
      chatgpt_plan_type: planType,
    },
  })).toString('base64url'),
  Buffer.from('signature').toString('base64url'),
].join('.');

const oauthTokenResponse = (overrides: Partial<{ access_token: string; refresh_token: string; expires_in: number }> = {}): Response => new Response(JSON.stringify({
  access_token: overrides.access_token ?? 'at_minted',
  refresh_token: overrides.refresh_token ?? 'rt_v2',
  id_token: idToken(),
  expires_in: overrides.expires_in ?? 3600,
}), { status: 200, headers: new Headers({ 'content-type': 'application/json' }) });

let current: UpstreamRecord | null;
let repo: UpstreamStateRepoStub;

beforeEach(() => {
  current = recordWithAccessToken();
  repo = createUpstreamStateRepoStub(() => current, state => {
    current = { ...current!, state: state as ChatGPTUpstreamState };
  });
  initUpstreamRuntimeRepo(() => ({ recordUpstreamMetric: async () => {}, upstreams: repo }));
});

afterEach(() => vi.restoreAllMocks());

describe('ChatGPT catalog and plugin lifecycle', () => {
  test('root package exports stay opaque without leaking provider-private service, pipeline, or coalescer internals', () => {
    expect('createChatGPTPlugin' in rootExports).toBe(true);
    expect('chatgptUpstreamModule' in rootExports).toBe(true);
    expect('createChatGPTService' in rootExports).toBe(false);
    expect('createChatGPTPipelines' in rootExports).toBe(false);
    expect('createChatGPTInFlightEnsures' in rootExports).toBe(false);
    expect('ensureChatGPTAccessTokenManaged' in rootExports).toBe(false);
  });

  test('getModels uses the cached access token when fresh and surfaces every catalog entry', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(modelsResponse());
    const models = await chatgptUpstreamModule.getModels(baseRecord, directFetcher);
    expect(models.map(m => m.id)).toEqual(['gpt-5.4', 'codex-auto-review', 'gpt-image-2']);
    expect(models[0].endpoints).toEqual({ openaiResponses: {} });
    expect(models[0].upstreamData).toEqual({ contextWindow: 272000, useResponsesLite: false });
    expect(models[1].upstreamData).toEqual({ contextWindow: 272000, useResponsesLite: true });
    expect(models[2]).toMatchObject({ kind: 'image', endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} } });
  });

  test('getModels mints an access token when none is cached, then fetches the catalog', async () => {
    current = baseRecord;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input as Request).url);
      if (url.includes('/oauth/token')) return oauthTokenResponse();
      if (url.includes('/codex/models')) return modelsResponse();
      throw new Error(`unexpected fetch ${url}`);
    });
    const models = await chatgptUpstreamModule.getModels(baseRecord, directFetcher);
    expect(models.map(m => m.id)).toEqual(['gpt-5.4', 'codex-auto-review', 'gpt-image-2']);
    const urls = fetchSpy.mock.calls.map(c => typeof c[0] === 'string' ? c[0] : (c[0] as URL | Request).toString());
    expect(urls.some(u => u.includes('/oauth/token'))).toBe(true);
    expect(urls.some(u => u.includes('/codex/models'))).toBe(true);
    const account = (current!.state as ChatGPTUpstreamState).accounts[0];
    expect(account.refresh_token).toBe('rt_v2');
    expect(account.accessToken?.token).toBe('at_minted');
  });

  test('getModels uses the refreshed access-token plan over import-time config', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => modelsResponse());
    current = recordWithAccessToken({ ...freshAccessToken, planType: 'free' });
    const downgraded = await chatgptUpstreamModule.getModels(baseRecord, directFetcher);
    expect(downgraded.map(model => model.id)).not.toContain('gpt-image-2');

    const importedFree: UpstreamRecord = {
      ...baseRecord,
      config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'free' }] },
    };
    current = recordWithAccessToken({ ...freshAccessToken, planType: 'plus' });
    const upgraded = await chatgptUpstreamModule.getModels(importedFree, directFetcher);
    expect(upgraded.map(model => model.id)).toContain('gpt-image-2');
  });

  test('createChatGPTPlugin resolves the runtime repo lazily per request without pinning the first repo', async () => {
    // Constructing the plugin before any request repo is bound must succeed.
    initUpstreamRuntimeRepo(() => { throw new Error('boot repo should not be read at construction'); });
    const plugin = createChatGPTPlugin();
    expect(plugin.kind).toBe('chatgpt');
    expect(Object.keys(plugin.pipelines).sort()).toEqual([
      'alphaSearch',
      'openaiImagesEdits',
      'openaiImagesGenerations',
      'openaiResponses',
      'openaiResponsesCompact',
    ]);

    let recordOne: UpstreamRecord = recordWithAccessToken({ ...freshAccessToken, token: 'token-request-1' });
    let recordTwo: UpstreamRecord = recordWithAccessToken({ ...freshAccessToken, token: 'token-request-2' });
    const repoOne: UpstreamRuntimeRepo = {
      upstreams: createUpstreamStateRepoStub(() => recordOne, next => { recordOne = { ...recordOne, state: next as ChatGPTUpstreamState }; }),
      recordUpstreamMetric: vi.fn(async () => {}),
    };
    const repoTwo: UpstreamRuntimeRepo = {
      upstreams: createUpstreamStateRepoStub(() => recordTwo, next => { recordTwo = { ...recordTwo, state: next as ChatGPTUpstreamState }; }),
      recordUpstreamMetric: vi.fn(async () => {}),
    };

    const observedTokens: string[] = [];
    const runSearch = async (activeRepo: UpstreamRuntimeRepo) => {
      initUpstreamRuntimeRepo(() => activeRepo);
      const detached: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { detached.push(work); } });
      try {
        const call = host.run(asEntry(plugin.pipelines.alphaSearch!), {
          'http.headers': [],
          upstream: toUpstreamSnapshot(baseRecord),
          model: stubUpstreamModelSnapshot({ id: 'gpt-5.4' }),
          payload: { id: 'search-1', query: 'lazy' },
        }, {
          services: createTestUpstreamServices(async (_url, init) => {
            observedTokens.push(new Headers(init.headers).get('authorization') ?? '');
            return new Response('ok', { headers: { 'x-codex-primary-used-percent': '12', 'x-codex-primary-window-minutes': '300' } });
          }),
        });
        await call;
        host.discard(call);
      } finally {
        host.close();
      }
      await Promise.all(detached);
    };

    await runSearch(repoOne);
    await runSearch(repoTwo);

    expect(observedTokens).toEqual(['Bearer token-request-1', 'Bearer token-request-2']);
    expect(repoOne.recordUpstreamMetric).toHaveBeenCalledTimes(1);
    expect(repoTwo.recordUpstreamMetric).toHaveBeenCalledTimes(1);
  });

  test('createChatGPTPlugin({ repo }) uses the injected repo and runScheduledTask validates records', async () => {
    initUpstreamRuntimeRepo(() => { throw new Error('global repo must not be accessed when explicit repo is injected'); });
    let injectedRecord: UpstreamRecord = recordWithAccessToken({ ...freshAccessToken, token: 'injected-token' });
    const recordUpstreamMetric = vi.fn(async () => {});
    const injectedRepo: UpstreamRuntimeRepo = {
      upstreams: createUpstreamStateRepoStub(() => injectedRecord, next => {
        injectedRecord = { ...injectedRecord, state: next as ChatGPTUpstreamState };
      }),
      recordUpstreamMetric,
    };

    const plugin = createChatGPTPlugin({ repo: injectedRepo });
    const models = await plugin.getModels(baseRecord, async (_url, init) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer injected-token');
      return modelsResponse();
    });
    expect(models.map(m => m.id)).toEqual(['gpt-5.4', 'codex-auto-review', 'gpt-image-2']);

    await expect(plugin.runScheduledTask({ ...baseRecord, kind: 'custom' }, { fetcher: async () => null }))
      .rejects.toThrow(/Expected upstream kind 'chatgpt'/);
  });

  test('concurrent refreshes across distinct createChatGPTPlugin instances never share in-flight coalescing or tokens', async () => {
    initUpstreamRuntimeRepo(() => { throw new Error('global repo must not be accessed when explicit repos are injected'); });

    let recordA: UpstreamRecord = {
      ...baseRecord,
      state: {
        accounts: [{
          ...(baseRecord.state as ChatGPTUpstreamState).accounts[0],
          refresh_token: 'rt_plugin_A',
          accessToken: null,
        }],
      },
    };
    let recordB: UpstreamRecord = {
      ...baseRecord,
      state: {
        accounts: [{
          ...(baseRecord.state as ChatGPTUpstreamState).accounts[0],
          refresh_token: 'rt_plugin_B',
          accessToken: null,
        }],
      },
    };

    const repoA: UpstreamRuntimeRepo = {
      upstreams: createUpstreamStateRepoStub(() => recordA, next => { recordA = { ...recordA, state: next as ChatGPTUpstreamState }; }),
      recordUpstreamMetric: vi.fn(async () => {}),
    };
    const repoB: UpstreamRuntimeRepo = {
      upstreams: createUpstreamStateRepoStub(() => recordB, next => { recordB = { ...recordB, state: next as ChatGPTUpstreamState }; }),
      recordUpstreamMetric: vi.fn(async () => {}),
    };

    const pluginA = createChatGPTPlugin({ repo: repoA });
    const pluginB = createChatGPTPlugin({ repo: repoB });

    let oauthArrived = 0;
    let releaseBoth!: () => void;
    const bothInFlight = new Promise<void>(resolve => { releaseBoth = resolve; });
    const seenBearers: Record<string, string> = {};

    const runPlugin = async (label: 'A' | 'B', plugin: ReturnType<typeof createChatGPTPlugin>) => {
      const detached: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { detached.push(work); } });
      try {
        const call = host.run(asEntry(plugin.pipelines.alphaSearch!), {
          'http.headers': [],
          upstream: toUpstreamSnapshot(baseRecord),
          model: stubUpstreamModelSnapshot({ id: 'gpt-5.4' }),
          payload: { id: `search-${label}`, query: label },
        }, {
          services: createTestUpstreamServices(async (url, init) => {
            if (url.includes('/oauth/token')) {
              const form = new URLSearchParams(new TextDecoder().decode(init.body as Uint8Array));
              expect(form.get('refresh_token')).toBe(`rt_plugin_${label}`);
              oauthArrived += 1;
              if (oauthArrived === 2) releaseBoth();
              await bothInFlight;
              return oauthTokenResponse({ access_token: `at_plugin_${label}`, refresh_token: `rt_plugin_${label}_v2` });
            }
            seenBearers[label] = new Headers(init.headers).get('authorization') ?? '';
            return new Response(`ok-${label}`);
          }),
        });
        await call;
        host.discard(call);
      } finally {
        host.close();
      }
      await Promise.all(detached);
    };

    await Promise.all([runPlugin('A', pluginA), runPlugin('B', pluginB)]);

    expect(oauthArrived).toBe(2);
    expect(seenBearers).toEqual({ A: 'Bearer at_plugin_A', B: 'Bearer at_plugin_B' });
    expect((recordA.state as ChatGPTUpstreamState).accounts[0]).toMatchObject({
      refresh_token: 'rt_plugin_A_v2',
      accessToken: { token: 'at_plugin_A' },
    });
    expect((recordB.state as ChatGPTUpstreamState).accounts[0]).toMatchObject({
      refresh_token: 'rt_plugin_B_v2',
      accessToken: { token: 'at_plugin_B' },
    });
  });
});

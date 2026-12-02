import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPerRequestFetcher, createRunUpstreamFetcher } from '../../src/dial/per-request.ts';
import { HttpCapture } from '../../src/dump/http-capture.ts';
import { initRepo } from '../../src/repo/index.ts';
import { InMemoryRepo } from '../repo/memory.ts';
import { saveUpstreamForTest } from '../repo/upstreams.ts';
import { initSocketDial, resetSocketDialForTesting, type SocketDial } from '@floway-dev/platform';
import { toUpstreamSnapshot, type ProxyFallbackEntry } from '@floway-dev/upstream';

const stubSocketDial: SocketDial = {
  connect: async () => {
    throw new Error('stub: per-request_test should not reach a real dial');
  },
  startTls: async () => {
    throw new Error('stub: per-request_test should not reach a real dial');
  },
};

const COPILOT_CONFIG = {
  githubHost: 'github.com',
  githubToken: 'tok',
  user: { login: 'u', avatar_url: '', name: null, id: 1 },
};

const upstream = (id: string, proxyFallbackList: ProxyFallbackEntry[]) => ({
  id,
  kind: 'copilot' as const,
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00Z',
  updatedAt: '2026-06-01T00:00:00Z',
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList,
  modelPrefix: null,
  hue: 210,
  config: COPILOT_CONFIG,
  state: null,
});

describe('createPerRequestFetcher', () => {
  beforeEach(() => {
    initSocketDial(stubSocketDial);
  });
  afterEach(() => {
    resetSocketDialForTesting();
  });

  it('isolates a malformed proxy URL to upstreams that reference it', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    const upBad = upstream('u_bad', [{ id: 'p_bad' }]);
    const upOk = upstream('u_ok', []);
    await saveUpstreamForTest(repo.upstreams, upBad);
    await saveUpstreamForTest(repo.upstreams, upOk);
    await repo.proxies.insert({ id: 'p_bad', name: 'Bad', url: 'gibberish-no-scheme', dialTimeoutSeconds: null });

    const fetcherFor = await createPerRequestFetcher('TEST', [upBad, upOk]);
    const badFetcher = fetcherFor('u_bad');
    await expect(badFetcher('https://example.com', { method: 'GET' }))
      .rejects.toThrow();
    fetcherFor('u_ok');
  });
});

describe('createRunUpstreamFetcher', () => {
  beforeEach(() => {
    initSocketDial(stubSocketDial);
  });
  afterEach(() => {
    resetSocketDialForTesting();
  });

  it('skips loading the proxy catalog when only direct transports are used, and loads once when proxies are referenced', async () => {
    const repo = new InMemoryRepo();
    const listSpy = vi.spyOn(repo.proxies, 'list');
    await repo.proxies.insert({ id: 'p_ok', name: 'OK', url: 'socks5://proxy.test:1080', dialTimeoutSeconds: null });
    await repo.proxies.insert({ id: 'p_bad', name: 'Bad', url: 'not-a-valid-proxy', dialTimeoutSeconds: null });

    const directUpstream = toUpstreamSnapshot(upstream('u_direct', [{ id: 'direct_fetch' }]));
    const proxiedA = toUpstreamSnapshot(upstream('u_proxy_a', [{ id: 'p_ok' }]));
    const proxiedB = toUpstreamSnapshot(upstream('u_proxy_b', [{ id: 'p_ok' }]));
    const brokenProxy = toUpstreamSnapshot(upstream('u_broken', [{ id: 'p_bad' }]));

    const { fetcher } = createRunUpstreamFetcher({
      repo,
      runtimeLocation: 'TEST',
      runDirectFetch: async () => new Response('direct-ok'),
      runProxied: async config => new Response(`proxied:${config.host}`),
    });

    const directRes = await (await fetcher(directUpstream))('https://direct.test', { method: 'GET' });
    expect(await directRes.text()).toBe('direct-ok');
    expect(listSpy).toHaveBeenCalledTimes(0);

    const proxiedResA = await (await fetcher(proxiedA))('https://a.test', { method: 'GET' });
    const proxiedResB = await (await fetcher(proxiedB))('https://b.test', { method: 'GET' });
    expect(await proxiedResA.text()).toBe('proxied:proxy.test');
    expect(await proxiedResB.text()).toBe('proxied:proxy.test');
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Malformed proxy URL error stays isolated to the upstream referencing it.
    const brokenFetcher = await fetcher(brokenProxy);
    await expect(brokenFetcher('https://broken.test', { method: 'GET' })).rejects.toThrow();
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('scopes HttpCapture wrapping to data-plane calls while auxiliary and unwrapped fetchers share the same cache without polluting capture.exchanges', async () => {
    const repo = new InMemoryRepo();
    const listSpy = vi.spyOn(repo.proxies, 'list');
    await repo.proxies.insert({ id: 'p_ok', name: 'OK', url: 'socks5://proxy.test:1080', dialTimeoutSeconds: null });

    const snap = toUpstreamSnapshot(upstream('u_shared', [{ id: 'p_ok' }]));
    const capture = new HttpCapture();
    const { fetcher, unwrappedFetcher } = createRunUpstreamFetcher({
      repo,
      runtimeLocation: 'TEST',
      capture,
      runProxied: async (_config, _target, request) => new Response(`ok:${request.path}`),
    });

    // Auxiliary token exchange / probe does not write into capture.exchanges.
    const aux = await fetcher(snap, { purpose: 'auxiliary' });
    const auxRes = await aux('https://auth.test/token', { method: 'POST', body: 'grant' });
    expect(await auxRes.text()).toBe('ok:/token');
    expect(capture.exchanges).toHaveLength(0);

    // Unwrapped fetcher (used by scope.run sub-requests) shares the exact cached
    // raw fetcher and also stays out of capture.exchanges.
    const sub = await unwrappedFetcher(snap);
    expect(sub).toBe(aux);
    const subRes = await sub('https://sub.test/search', { method: 'GET' });
    expect(await subRes.text()).toBe('ok:/search');
    expect(capture.exchanges).toHaveLength(0);

    // Data-plane call wraps with HttpCapture and records the exchange.
    const dataPlane = await fetcher(snap);
    const dpRes = await dataPlane('https://api.test/v1/chat/completions', { method: 'POST', body: '{"hi":1}' });
    expect(await dpRes.text()).toBe('ok:/v1/chat/completions');
    expect(capture.exchanges).toHaveLength(1);
    expect(capture.exchanges[0]?.upstreamId).toBe('u_shared');
    expect(capture.exchanges[0]?.request.url).toBe('https://api.test/v1/chat/completions');
    expect(listSpy).toHaveBeenCalledTimes(1);
  });
});

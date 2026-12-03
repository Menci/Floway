import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createPerRequestFetcher,
  createRunUpstreamFetcher,
} from '../../src/dial/per-request.ts';
import { HttpCapture } from '../../src/dump/http-capture.ts';
import { initRepo } from '../../src/repo/index.ts';
import { InMemoryRepo } from '../repo/memory.ts';
import { saveUpstreamForTest } from '../repo/upstreams.ts';
import { initSocketDial, resetSocketDialForTesting, type SocketDial } from '@floway-dev/platform';
import { stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { ProxyFallbackEntry } from '@floway-dev/upstream';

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
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    initSocketDial(stubSocketDial);
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetSocketDialForTesting();
  });

  it('lazily resolves and caches proxy catalog per upstream, capturing only data-plane exchanges', async () => {
    const repo = new InMemoryRepo();
    await repo.proxies.insert({ id: 'p_1', name: 'One', url: 'socks5://proxy1.test:1080', dialTimeoutSeconds: null });
    const listSpy = vi.spyOn(repo.proxies, 'list');
    globalThis.fetch = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch;

    const capture = new HttpCapture();
    const { fetcher, unwrappedFetcher } = createRunUpstreamFetcher({
      repo,
      runtimeLocation: 'TEST',
      capture,
    });

    const snap = stubUpstreamSnapshot({
      id: 'u_lazy',
      proxyFallbackList: [{ id: 'direct_fetch' }, { id: 'p_1' }],
    });

    // Proxy catalog is not queried until an upstream fetcher is actually requested.
    expect(listSpy).not.toHaveBeenCalled();

    const dataPlane = await fetcher(snap);
    const aux = await fetcher(snap, { purpose: 'auxiliary' });
    const unwrapped = await unwrappedFetcher(snap);

    // Per-upstream resolution is cached across data-plane, auxiliary, and unwrapped calls.
    expect(listSpy).toHaveBeenCalledTimes(1);

    expect(await (await aux('https://upstream.test/token', { method: 'POST' })).text()).toBe('ok');
    expect(await (await unwrapped('https://upstream.test/sub', { method: 'POST' })).text()).toBe('ok');
    expect(capture.exchanges).toHaveLength(0);

    expect(await (await dataPlane('https://upstream.test/v1/chat/completions', { method: 'POST' })).text()).toBe('ok');
    expect(capture.exchanges).toHaveLength(1);
    expect(capture.exchanges[0]?.upstreamId).toBe('u_lazy');
    expect(capture.exchanges[0]?.response?.complete).toBe(true);
  });
});

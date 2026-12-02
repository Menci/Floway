import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFetcher } from '../../src/dial/fetcher.ts';
import type { ProxyEntry } from '../../src/dial/proxy-catalog.ts';
import { InMemoryRepo } from '../repo/memory.ts';
import { saveUpstreamForTest } from '../repo/upstreams.ts';
import { ProxyDialError, type ProxyConfig, type SocketDial } from '@floway-dev/proxy';
import type { UpstreamRecord } from '@floway-dev/upstream';

const customUpstreamRecord = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { baseUrl: 'https://custom.test', apiKey: '', endpoints: {}, ingressHeadersRules: [] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
});

const stubSocketDial: SocketDial = {
  connect: async () => {
    throw new Error('stub socket dial — runProxied is mocked, this should not be called');
  },
  startTls: async () => {
    throw new Error('stub socket dial — runProxied is mocked, this should not be called');
  },
};

const seededRepo = async (): Promise<InMemoryRepo> => {
  const repo = new InMemoryRepo();
  for (const id of ['a', 'b']) await repo.proxies.insert({ id, name: id, url: `socks5://${id}:1`, dialTimeoutSeconds: null });
  await saveUpstreamForTest(repo.upstreams, customUpstreamRecord('u'));
  return repo;
};

describe('createFetcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  const proxyA: ProxyEntry = { config: { kind: 'socks5', host: 'a', port: 1, name: 'a' }, dialTimeoutMs: null };
  const proxyB: ProxyEntry = { config: { kind: 'socks5', host: 'b', port: 1, name: 'b' }, dialTimeoutMs: null };

  it('first-pass tries each non-backoff entry in order and short-circuits on success', async () => {
    const repo = await seededRepo();
    await repo.proxyBackoffs.recordDialFailure('a', 'u', 'x');
    const calls: string[] = [];
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }, { id: 'b' }, { id: 'direct_fetch' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA], ['b', proxyB]]),
      runProxied: async (config: ProxyConfig) => {
        calls.push(config.host);
        return new Response('ok');
      },
      runDirectFetch: async () => {
        calls.push('direct');
        return new Response('direct');
      },
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });
    const res = await fetcher('https://api.openai.com/v1/models', { method: 'GET' });
    expect(await res.text()).toBe('ok');
    expect(calls).toEqual(['b']);
  });

  it('tags the unknown-proxy-id failure as stage=config so it does not register against backoff', async () => {
    const repo = await seededRepo();
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'p_unknown' }],
      runtimeLocation: 'TEST',
      proxyById: new Map(),
      runProxied: async () => new Response('proxy'),
      runDirectFetch: async () => { throw new Error('unreachable'); },
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });
    await expect(
      fetcher('https://api.openai.com', { method: 'GET' }),
    ).rejects.toMatchObject({
      name: 'ProxyDialError',
      stage: 'config',
    });
    const rows = await repo.proxyBackoffs.listForUpstream('u');
    expect(rows).toEqual([]);
  });

  it('non-ProxyDialError errors propagate immediately and do not update backoff', async () => {
    const repo = await seededRepo();
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async () => { throw new Error('upstream 500'); },
      runDirectFetch: async () => new Response('ok'),
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });
    await expect(fetcher('https://api.openai.com', { method: 'GET' })).rejects.toThrow('upstream 500');
    expect(await repo.proxyBackoffs.listForUpstream('u')).toEqual([]);
  });

  it('uses one implicit fetch for a Cloudflare CONNECT rejection when the current colo has no fetch entry', async () => {
    const repo = await seededRepo();
    const blocked = new Error('blocked by workerd');
    const dial: SocketDial & { shouldConnectErrorFallbackToFetch(error: unknown): boolean } = {
      ...stubSocketDial,
      shouldConnectErrorFallbackToFetch: error => error === blocked,
    };
    const calls: string[] = [];
    const body = new FormData();
    body.set('prompt', 'hello');
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_connect' }, { id: 'a' }, { id: 'direct_fetch', colos: ['NRT'] }],
      runtimeLocation: 'HKG',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async () => { throw new Error('unexpected proxy'); },
      runDirectConnect: async () => {
        calls.push('connect');
        throw new ProxyDialError('tcp connect failed', 'tcp-connect', { cause: blocked });
      },
      runDirectFetch: async (_url, init) => {
        calls.push('fetch');
        expect(new Headers(init.headers).get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
        if (!(init.body instanceof Uint8Array)) throw new Error('expected buffered fetch body');
        expect(new TextDecoder().decode(init.body)).toContain('hello');
        return new Response('fetched', { status: 503 });
      },
      socketDial: () => dial,
    });

    const response = await fetcher('https://example.com/generate', { method: 'POST', body });

    expect(await response.text()).toBe('fetched');
    expect(response.status).toBe(503);
    expect(calls).toEqual(['connect', 'fetch']);
    expect(await repo.proxyBackoffs.listForUpstream('u')).toEqual([]);
  });

  it('does not implicitly fetch on other direct-connect failures', async () => {
    const blocked = new Error('blocked by workerd');
    const fetch = vi.fn(async () => new Response('fetched'));
    const run = (stage: ProxyDialError['stage'], cause: Error, socketDial: SocketDial) => createFetcher({
      repo: new InMemoryRepo(),
      upstreamId: 'u',
      fallbackList: [],
      runtimeLocation: 'HKG',
      proxyById: new Map(),
      runProxied: async () => { throw new Error('unexpected proxy'); },
      runDirectConnect: async () => { throw new ProxyDialError('dial failed', stage, { cause }); },
      runDirectFetch: fetch,
      socketDial: () => socketDial,
    });
    const cloudflareDial = { ...stubSocketDial, shouldConnectErrorFallbackToFetch: (error: unknown) => error === blocked };

    await expect(run('inner-tls', blocked, cloudflareDial)('https://example.com', { method: 'GET' })).rejects.toBeInstanceOf(ProxyDialError);
    await expect(run('tcp-connect', new Error('connection refused'), cloudflareDial)('https://example.com', { method: 'GET' })).rejects.toBeInstanceOf(ProxyDialError);
    await expect(run('tcp-connect', blocked, stubSocketDial)('https://example.com', { method: 'GET' })).rejects.toBeInstanceOf(ProxyDialError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops the fallback chain immediately when request signal is aborted without sniffing error classes', async () => {
    const repo = await seededRepo();
    const calls: string[] = [];
    const controller = new AbortController();
    const customCancelReason = new Error('cancelled mid-dial');
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }, { id: 'direct_fetch' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async (config: ProxyConfig) => {
        calls.push(`proxy:${config.host}`);
        controller.abort(customCancelReason);
        throw new ProxyDialError('interrupted during tcp-connect', 'tcp-connect', { cause: customCancelReason });
      },
      runDirectFetch: async () => {
        calls.push('direct');
        return new Response('direct-should-not-be-called');
      },
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });
    await expect(fetcher('https://api.openai.com', { method: 'GET', signal: controller.signal }))
      .rejects.toThrow('interrupted during tcp-connect');
    expect(calls).toEqual(['proxy:a']);
    // Cancellation must not register dial backoff on the proxy.
    expect(await repo.proxyBackoffs.listForUpstream('u')).toEqual([]);
  });

  it('replays a Uint8Array request body identically across fallback attempts', async () => {
    const repo = await seededRepo();
    const observed: string[] = [];
    const body = new TextEncoder().encode('request body');
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }, { id: 'direct_fetch' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async (_config, _target, request) => {
        if (!(request.body instanceof Uint8Array)) throw new Error('expected Uint8Array body');
        observed.push(new TextDecoder().decode(request.body));
        throw new ProxyDialError('proxy unavailable', 'tcp-connect');
      },
      runDirectFetch: async (_url, init) => {
        if (!(init.body instanceof Uint8Array)) throw new Error('expected Uint8Array body');
        observed.push(new TextDecoder().decode(init.body));
        return new Response('direct');
      },
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });

    const response = await fetcher('https://api.openai.com/v1/responses', { method: 'POST', body });

    expect(await response.text()).toBe('direct');
    expect(observed).toEqual(['request body', 'request body']);
  });

  it('does not discard a healthy Response when the success-path backoff clear rejects', async () => {
    const repo = await seededRepo();
    await repo.proxyBackoffs.recordDialFailure('a', 'u', 'old');
    const original = repo.proxyBackoffs.recordDialSuccess.bind(repo.proxyBackoffs);
    repo.proxyBackoffs.recordDialSuccess = async () => { throw new Error('transient store outage'); };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async () => new Response('ok'),
      runDirectFetch: async () => new Response('direct'),
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });
    const res = await fetcher('https://api.openai.com', { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    repo.proxyBackoffs.recordDialSuccess = original;
    warnSpy.mockRestore();
  });

  it('neither consults nor records backoff state without a saved upstream', async () => {
    const repo = await seededRepo();
    await repo.proxyBackoffs.recordDialFailure('a', 'u', 'saved upstream cooldown');
    const before = await repo.proxyBackoffs.listAll();
    const calls: string[] = [];
    const fetcher = createFetcher({
      repo,
      upstreamId: null,
      fallbackList: [{ id: 'a' }, { id: 'b' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA], ['b', proxyB]]),
      runProxied: async config => {
        calls.push(config.host);
        if (config.host === 'a') throw new ProxyDialError('tcp connect failed', 'tcp-connect');
        return new Response('ok');
      },
      runDirectFetch: async () => new Response('direct'),
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });

    expect(await (await fetcher('https://api.openai.com', { method: 'GET' })).text()).toBe('ok');
    expect(calls).toEqual(['a', 'b']);
    expect(await repo.proxyBackoffs.listAll()).toEqual(before);
  });
});

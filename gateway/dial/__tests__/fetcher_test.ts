import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFetcher } from '../src/fetcher.ts';
import { PROXY_DIAL_BACKOFF_POLICY } from '../src/proxy-backoff.ts';
import type { ProxyEntry } from '../src/proxy-catalog.ts';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import {
  HttpBodySourceError,
  HttpTransportError,
  isFailoverTransportError,
  isReplayableBody,
  readReplayableBody,
  type ReplayableBody,
} from '@floway-dev/http';
import { ProxyDialError, type ProxyConfig, type SocketDial } from '@floway-dev/proxy';
import type { UpstreamRecord } from '@floway-dev/upstream-shared';

const customUpstreamRecord = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00Z',
  updatedAt: '2026-06-01T00:00:00Z',
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-test',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: false, authStyle: 'bearer' },
  },
  state: null,
});

const stubSocketDial: SocketDial = {
  connect: async () => {
    throw new Error('stub socket dial — runProxied is mocked, this should not be called');
  },
  startTls: async () => {
    throw new Error('stub socket dial — runProxied is mocked, this should not be called');
  },
};

// Backoff rows reference saved proxies and upstreams, so the fixtures the
// fetcher dials through exist in the repository it records against.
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
    await repo.proxyBackoffs.recordDialFailure('a', 'u', 'x', PROXY_DIAL_BACKOFF_POLICY);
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
      // No direct-fetch fallback — the only entry is the unknown id, so the
      // call fails and the typed ProxyDialError surfaces directly (single-
      // entry chains skip the AggregateError wrapper).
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
    // The unknown-id failure is a control-plane race, not a dial-stage
    // failure: backoff entries must stay untouched.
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

  it('rethrows AbortError without continuing the chain when request signal is aborted', async () => {
    const repo = await seededRepo();
    const calls: string[] = [];
    const controller = new AbortController();
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_fetch' }, { id: 'a' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async (config: ProxyConfig) => {
        calls.push(`proxy:${config.host}`);
        return new Response('proxy-should-not-be-called');
      },
      runDirectFetch: async () => {
        calls.push('direct');
        const reason = new DOMException('client gone', 'AbortError');
        controller.abort(reason);
        throw reason;
      },
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });
    await expect(fetcher('https://api.openai.com', { method: 'GET', signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual(['direct']);
    // No proxy was attempted, so backoff stays empty.
    expect(await repo.proxyBackoffs.listForUpstream('u')).toEqual([]);
  });

  it('treats a stray AbortError with an unaborted signal as a transport failure eligible for fallback and failover', async () => {
    const repo = await seededRepo();
    const calls: string[] = [];
    const controller = new AbortController();
    const fetcherWithFallback = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_fetch' }, { id: 'a' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async (config: ProxyConfig) => {
        calls.push(`proxy:${config.host}`);
        return new Response('recovered-via-proxy');
      },
      runDirectFetch: async () => {
        calls.push('direct');
        throw new DOMException('internal fetch abort', 'AbortError');
      },
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });

    const recovered = await fetcherWithFallback('https://api.openai.com', { method: 'GET', signal: controller.signal });
    expect(await recovered.text()).toBe('recovered-via-proxy');
    expect(calls).toEqual(['direct', 'proxy:a']);

    const exhaustedFetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_fetch' }],
      runtimeLocation: 'TEST',
      proxyById: new Map(),
      runProxied: async () => new Response('unreachable'),
      runDirectFetch: async () => {
        throw new DOMException('internal fetch abort', 'AbortError');
      },
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });
    const error = await exhaustedFetcher('https://api.openai.com', { method: 'GET', signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpTransportError);
    expect(isFailoverTransportError(error)).toBe(true);
  });

  it('replays a streaming ReplayableBody from proxy failure to direct_fetch fallback without buffering', async () => {
    const repo = await seededRepo();
    const payload = new TextEncoder().encode('streamed-multipart-payload');
    let openCount = 0;
    const replayableBody: ReplayableBody = {
      contentLength: payload.byteLength,
      open: () => {
        openCount += 1;
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload.slice(0, 9));
            controller.enqueue(payload.slice(9));
            controller.close();
          },
        });
      },
    };
    const observed: string[] = [];
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }, { id: 'direct_fetch' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async (_config, _target, request) => {
        expect(request.body).toBe(replayableBody);
        expect(openCount).toBe(0);
        if (!isReplayableBody(request.body)) throw new Error('expected ReplayableBody');
        observed.push(new TextDecoder().decode(await readReplayableBody(request.body)));
        throw new ProxyDialError('proxy unavailable', 'tcp-connect');
      },
      runDirectFetch: async (_url, init) => {
        expect(init.body).toBe(replayableBody);
        expect(openCount).toBe(1);
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody on direct_fetch fallback');
        observed.push(new TextDecoder().decode(await readReplayableBody(init.body)));
        return new Response('direct-replayable-ok');
      },
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });

    const response = await fetcher('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: [['content-type', 'multipart/form-data; boundary=test']],
      body: replayableBody,
    });

    expect(await response.text()).toBe('direct-replayable-ok');
    expect(openCount).toBe(2);
    expect(observed).toEqual(['streamed-multipart-payload', 'streamed-multipart-payload']);
  });

  it('replays a buffered byte body cleanly across fallback attempts', async () => {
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
    // Pre-record a failure so recordDialSuccess has a row to DELETE; then
    // wedge the backoff repo so the clear write rejects mid-call. The
    // Response we already hold MUST reach the caller — bookkeeping
    // failures cannot shadow request outcomes (mirrors the failure
    // path's existing log-and-swallow policy).
    const repo = await seededRepo();
    await repo.proxyBackoffs.recordDialFailure('a', 'u', 'old', PROXY_DIAL_BACKOFF_POLICY);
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
    await repo.proxyBackoffs.recordDialFailure('a', 'u', 'saved upstream cooldown', PROXY_DIAL_BACKOFF_POLICY);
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
    // A saved upstream's cooldown on 'a' does not steer this dial, and the
    // failure on 'a' plus the success on 'b' leave the table untouched.
    expect(calls).toEqual(['a', 'b']);
    expect(await repo.proxyBackoffs.listAll()).toEqual(before);
  });

  it('falls back to direct connect and implicit fetch when runtimeLocation is null and no colo-scoped entry matches', async () => {
    const repo = await seededRepo();
    const blocked = new Error('blocked by workerd');
    const dial: SocketDial & { shouldConnectErrorFallbackToFetch(error: unknown): boolean } = {
      ...stubSocketDial,
      shouldConnectErrorFallbackToFetch: error => error === blocked,
    };
    const calls: string[] = [];
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a', colos: ['HKG'] }],
      runtimeLocation: null,
      proxyById: new Map([['a', proxyA]]),
      runProxied: async () => { throw new Error('unexpected proxy'); },
      runDirectConnect: async () => {
        calls.push('connect');
        throw new ProxyDialError('tcp connect failed', 'tcp-connect', { cause: blocked });
      },
      runDirectFetch: async () => {
        calls.push('fetch');
        return new Response('direct');
      },
      socketDial: () => dial,
    });

    const response = await fetcher('https://api.openai.com/v1/models', { method: 'GET' });
    expect(await response.text()).toBe('direct');
    expect(calls).toEqual(['connect', 'fetch']);
  });

  it('preserves repeated [string, string][] header lines verbatim when falling back to direct_fetch', async () => {
    const repo = await seededRepo();
    let directFetchHeaders: HeadersInit | undefined;
    const fetcher = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }, { id: 'direct_fetch' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async () => {
        throw new ProxyDialError('proxy unavailable', 'tcp-connect');
      },
      runDirectFetch: async (_url, init) => {
        directFetchHeaders = init.headers;
        return new Response('direct');
      },
      runDirectConnect: async () => new Response('direct connect'),
      socketDial: () => stubSocketDial,
    });

    const wireHeaders: [string, string][] = [
      ['X-Custom-Multi', 'first'],
      ['X-Custom-Multi', 'second'],
      ['Authorization', 'Bearer token-1'],
    ];
    const response = await fetcher('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: wireHeaders,
      body: new TextEncoder().encode('{"ok":true}'),
    });

    expect(await response.text()).toBe('direct');
    expect(directFetchHeaders).toEqual(wireHeaders);
  });

  it('rethrows HttpBodySourceError immediately across direct_fetch, proxy, and direct_connect without fallback or backoff', async () => {
    const repo = await seededRepo();
    const bodyErr = new HttpBodySourceError('missing spilled blob');
    const undiciWrapped = new TypeError('fetch failed', { cause: bodyErr });

    // 1. direct_fetch failing with Undici-wrapped HttpBodySourceError must NOT fall back to proxy a.
    const calls1: string[] = [];
    const fetcherDirectFirst = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_fetch' }, { id: 'a' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA]]),
      runDirectFetch: async () => {
        calls1.push('direct_fetch');
        throw undiciWrapped;
      },
      runProxied: async () => {
        calls1.push('proxy:a');
        return new Response('should-not-run');
      },
      runDirectConnect: async () => new Response('unused'),
      socketDial: () => stubSocketDial,
    });
    const err1 = await fetcherDirectFirst('https://api.openai.com/v1/responses', { method: 'POST' }).catch((e: unknown) => e);
    expect(err1).toBe(bodyErr);
    expect(calls1).toEqual(['direct_fetch']);
    expect(await repo.proxyBackoffs.listForUpstream('u')).toEqual([]);

    // 2. Proxy failing with HttpBodySourceError must NOT fall back to proxy b / direct_fetch and must NOT record backoff.
    const calls2: string[] = [];
    const fetcherProxyFirst = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }, { id: 'b' }, { id: 'direct_fetch' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA], ['b', proxyB]]),
      runProxied: async config => {
        calls2.push(`proxy:${config.host}`);
        throw bodyErr;
      },
      runDirectFetch: async () => {
        calls2.push('direct_fetch');
        return new Response('should-not-run');
      },
      runDirectConnect: async () => new Response('unused'),
      socketDial: () => stubSocketDial,
    });
    const err2 = await fetcherProxyFirst('https://api.openai.com/v1/responses', { method: 'POST' }).catch((e: unknown) => e);
    expect(err2).toBe(bodyErr);
    expect(calls2).toEqual(['proxy:a']);
    expect(await repo.proxyBackoffs.listForUpstream('u')).toEqual([]);

    // 3. direct_connect failing with HttpBodySourceError must NOT fall back to implicit fetch or sibling proxies.
    const calls3: string[] = [];
    const cloudflareDial: SocketDial & { shouldConnectErrorFallbackToFetch(error: unknown): boolean } = {
      ...stubSocketDial,
      shouldConnectErrorFallbackToFetch: () => true,
    };
    const fetcherConnectFirst = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_connect' }, { id: 'a' }],
      runtimeLocation: 'HKG',
      proxyById: new Map([['a', proxyA]]),
      runDirectConnect: async () => {
        calls3.push('direct_connect');
        throw new ProxyDialError('wrapped body source failure', 'tcp-connect', { cause: bodyErr });
      },
      runDirectFetch: async () => {
        calls3.push('direct_fetch');
        return new Response('should-not-run');
      },
      runProxied: async () => {
        calls3.push('proxy:a');
        return new Response('should-not-run');
      },
      socketDial: () => cloudflareDial,
    });
    const err3 = await fetcherConnectFirst('https://api.openai.com/v1/responses', { method: 'POST' }).catch((e: unknown) => e);
    expect(err3).toBe(bodyErr);
    expect(calls3).toEqual(['direct_connect']);
    expect(await repo.proxyBackoffs.listForUpstream('u')).toEqual([]);

    // 4. direct_connect falling back to implicit runDirectFetch which rejects with Undici-wrapped HttpBodySourceError
    //    must unwrap directly without falling back to proxy a.
    const calls4: string[] = [];
    const blocked = new Error('blocked by workerd');
    const implicitFallbackDial: SocketDial & { shouldConnectErrorFallbackToFetch(error: unknown): boolean } = {
      ...stubSocketDial,
      shouldConnectErrorFallbackToFetch: error => error === blocked,
    };
    const fetcherImplicitFetch = createFetcher({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_connect' }, { id: 'a' }],
      runtimeLocation: 'HKG',
      proxyById: new Map([['a', proxyA]]),
      runDirectConnect: async () => {
        calls4.push('direct_connect');
        throw new ProxyDialError('tcp connect failed', 'tcp-connect', { cause: blocked });
      },
      runDirectFetch: async () => {
        calls4.push('implicit_direct_fetch');
        throw undiciWrapped;
      },
      runProxied: async () => {
        calls4.push('proxy:a');
        return new Response('should-not-run');
      },
      socketDial: () => implicitFallbackDial,
    });
    const err4 = await fetcherImplicitFetch('https://api.openai.com/v1/responses', { method: 'POST' }).catch((e: unknown) => e);
    expect(err4).toBe(bodyErr);
    expect(calls4).toEqual(['direct_connect', 'implicit_direct_fetch']);
    expect(await repo.proxyBackoffs.listForUpstream('u')).toEqual([]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createOnDemandFetcherFactory } from '../src/per-request.ts';
import type { ProxyEntry } from '../src/proxy-catalog.ts';
import { createWebSocketDialer } from '../src/websocket-dialer.ts';
import { InMemoryRepo, saveUpstreamForTest, TEST_PROXY_DIAL_BACKOFF_POLICY } from '@floway-dev/gateway-repo/testing';
import {
  HttpTransportError,
  WebSocketUpgradeRejectedError,
  type NativeWebSocketLike,
  type WebSocketClientConnection,
} from '@floway-dev/http';
import { initFetch, initSocketDial, type SocketDial } from '@floway-dev/platform';
import { resetSocketDialForTesting } from '@floway-dev/platform/testing';
import { ProxyDialError, type ProxyConfig } from '@floway-dev/proxy';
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
    throw new Error('stub socket dial — should not be reached');
  },
  startTls: async () => {
    throw new Error('stub socket dial — should not be reached');
  },
};

const makeStubConnection = (tag: string): WebSocketClientConnection => ({
  responseHeaders: [['x-dial-tag', tag]],
  readable: new ReadableStream({ start(c) { c.close(); } }),
  sendText: async () => {},
  sendBinary: async () => {},
  isOpen: true,
  closeInfo: null,
  closed: new Promise(() => {}),
  close: async () => {},
  abort: async () => {},
});

const seededRepo = async (): Promise<InMemoryRepo> => {
  const repo = new InMemoryRepo();
  for (const id of ['a', 'b']) await repo.proxies.insert({ id, name: id, url: `socks5://${id}:1`, dialTimeoutSeconds: null });
  await saveUpstreamForTest(repo.upstreams, customUpstreamRecord('u'));
  return repo;
};

const proxyA: ProxyEntry = { config: { kind: 'socks5', host: 'a', port: 1, name: 'a' }, dialTimeoutMs: null };
const proxyB: ProxyEntry = { config: { kind: 'socks5', host: 'b', port: 1, name: 'b' }, dialTimeoutMs: null };

describe('createWebSocketDialer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('skips backed-off proxies on pass 1 and retries them on pass 2 if healthy entries fail', async () => {
    const repo = await seededRepo();
    await repo.proxyBackoffs.recordDialFailure('a', 'u', 'prior timeout', TEST_PROXY_DIAL_BACKOFF_POLICY);
    const calls: string[] = [];
    const dialer = createWebSocketDialer({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }, { id: 'b' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA], ['b', proxyB]]),
      runProxied: async (config: ProxyConfig, target, req) => {
        calls.push(`${config.host}:${target.host}:${target.port}:${req.path}`);
        if (config.host === 'b') throw new ProxyDialError('b unreachable', 'tcp-connect');
        return makeStubConnection('proxy-a');
      },
      runDirectConnect: async () => makeStubConnection('direct'),
      socketDial: () => stubSocketDial,
    });

    const conn = await dialer('wss://api.openai.com/v1/responses?foo=1', {
      headers: [['Authorization', 'Bearer sk-1']],
    });
    expect(conn.responseHeaders).toEqual([['x-dial-tag', 'proxy-a']]);
    expect(calls).toEqual([
      'b:api.openai.com:443:/v1/responses?foo=1',
      'a:api.openai.com:443:/v1/responses?foo=1',
    ]);
    // Proxy 'a' recovered (cleared), proxy 'b' recorded failure.
    const rows = await repo.proxyBackoffs.listForUpstream('u');
    expect(rows.map(r => r.proxyId)).toEqual(['b']);
  });

  it('propagates WebSocketUpgradeRejectedError immediately without poisoning backoff or trying next fallback', async () => {
    const repo = await seededRepo();
    const calls: string[] = [];
    const rejected = new WebSocketUpgradeRejectedError({
      status: 429,
      statusText: 'Too Many Requests',
      headers: [['Retry-After', '10']],
      body: new TextEncoder().encode('rate limited'),
    });
    const dialer = createWebSocketDialer({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }, { id: 'b' }, { id: 'direct_connect' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA], ['b', proxyB]]),
      runProxied: async config => {
        calls.push(`proxy:${config.host}`);
        throw rejected;
      },
      runDirectConnect: async () => {
        calls.push('direct');
        return makeStubConnection('direct');
      },
      socketDial: () => stubSocketDial,
    });

    const err = await dialer('wss://api.openai.com/v1/responses').catch((e: unknown) => e);
    expect(err).toBe(rejected);
    expect(calls).toEqual(['proxy:a']);
    expect(await repo.proxyBackoffs.listForUpstream('u')).toEqual([]);
  });

  it('falls back from Cloudflare direct_connect rejection to direct_fetch Upgrade returning response.webSocket', async () => {
    const repo = await seededRepo();
    const blocked = new Error('blocked by workerd');
    const cloudflareDial: SocketDial & { shouldConnectErrorFallbackToFetch(error: unknown): boolean } = {
      ...stubSocketDial,
      shouldConnectErrorFallbackToFetch: error => error === blocked,
    };

    let accepted = false;
    const sent: string[] = [];
    const fakeNativeWs: NativeWebSocketLike & { accept(): void } = {
      readyState: 1,
      accept() { accepted = true; },
      send(data) { sent.push(String(data)); },
      close() {},
      addEventListener() {},
      removeEventListener() {},
    };

    const calls: string[] = [];
    const dialer = createWebSocketDialer({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_connect' }, { id: 'a' }],
      runtimeLocation: 'HKG',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async () => { throw new Error('unexpected proxy'); },
      runDirectConnect: async () => {
        calls.push('direct_connect');
        throw new ProxyDialError('cf blocked', 'tcp-connect', { cause: blocked });
      },
      runDirectFetch: async (url, init) => {
        calls.push(`direct_fetch:${url}`);
        expect(init.headers).toContainEqual(['Upgrade', 'websocket']);
        expect(init.headers).toContainEqual(['Authorization', 'Bearer tok']);
        const res = {
          status: 101,
          statusText: 'Switching Protocols',
          headers: new Headers([['x-cf-ws', 'ok']]),
          body: null,
          webSocket: fakeNativeWs,
        };
        return res as unknown as Response;
      },
      socketDial: () => cloudflareDial,
    });

    const conn = await dialer('wss://chatgpt.com/backend-api/codex/responses', {
      headers: [['Authorization', 'Bearer tok']],
    });
    expect(accepted).toBe(true);
    expect(calls).toEqual([
      'direct_connect',
      'direct_fetch:https://chatgpt.com/backend-api/codex/responses',
    ]);
    expect(conn.responseHeaders).toContainEqual(['x-cf-ws', 'ok']);
    await conn.sendText('{"type":"response.create"}');
    expect(sent).toEqual(['{"type":"response.create"}']);
  });

  it('throws WebSocketUpgradeRejectedError on non-101 direct_fetch without advancing fallback', async () => {
    const repo = await seededRepo();
    const calls: string[] = [];
    const dialer = createWebSocketDialer({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_fetch' }, { id: 'a' }],
      runtimeLocation: 'HKG',
      proxyById: new Map([['a', proxyA]]),
      runProxied: async () => {
        calls.push('proxy:a');
        return makeStubConnection('proxy-a');
      },
      runDirectConnect: async () => makeStubConnection('direct'),
      runDirectFetch: async () => {
        calls.push('direct_fetch');
        return new Response('{"error":"upgrade_disabled"}', {
          status: 400,
          statusText: 'Bad Request',
          headers: { 'content-type': 'application/json' },
        });
      },
      socketDial: () => stubSocketDial,
    });

    const err = await dialer('wss://api.openai.com/v1/responses').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebSocketUpgradeRejectedError);
    expect((err as WebSocketUpgradeRejectedError).status).toBe(400);
    expect(new TextDecoder().decode((err as WebSocketUpgradeRejectedError).body)).toBe('{"error":"upgrade_disabled"}');
    expect(calls).toEqual(['direct_fetch']);
  });

  it('delegates direct_fetch to runDirectConnect when runDirectFetch is omitted (Node.js)', async () => {
    const repo = await seededRepo();
    const seenTargets: { host: string; port: number; tls: boolean; path: string }[] = [];
    const dialer = createWebSocketDialer({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_fetch' }],
      runtimeLocation: 'TEST',
      proxyById: new Map(),
      runProxied: async () => makeStubConnection('proxy'),
      runDirectConnect: async (target, req) => {
        seenTargets.push({ host: target.host, port: target.port, tls: target.tls, path: req.path });
        return makeStubConnection('direct-connect');
      },
      socketDial: () => stubSocketDial,
    });

    const conn = await dialer('ws://127.0.0.1:8787/v1/responses');
    expect(conn.responseHeaders).toEqual([['x-dial-tag', 'direct-connect']]);
    expect(seenTargets).toEqual([{ host: '127.0.0.1', port: 8787, tls: false, path: '/v1/responses' }]);
  });

  it('short-circuits immediately on caller AbortSignal and wraps exhausted transport failures in HttpTransportError', async () => {
    const repo = await seededRepo();
    const ac = new AbortController();
    const calls: string[] = [];
    const dialerAbort = createWebSocketDialer({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'a' }, { id: 'b' }],
      runtimeLocation: 'TEST',
      proxyById: new Map([['a', proxyA], ['b', proxyB]]),
      runProxied: async config => {
        calls.push(config.host);
        const reason = new DOMException('cancelled', 'AbortError');
        ac.abort(reason);
        throw reason;
      },
      runDirectConnect: async () => makeStubConnection('direct'),
      socketDial: () => stubSocketDial,
    });
    await expect(dialerAbort('wss://api.openai.com/v1/responses', { signal: ac.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual(['a']);

    const dialerFail = createWebSocketDialer({
      repo,
      upstreamId: 'u',
      fallbackList: [{ id: 'direct_connect' }],
      runtimeLocation: 'TEST',
      proxyById: new Map(),
      runProxied: async () => makeStubConnection('proxy'),
      runDirectConnect: async () => { throw new Error('ECONNREFUSED'); },
      socketDial: () => stubSocketDial,
    });
    await expect(dialerFail('wss://api.openai.com/v1/responses')).rejects.toBeInstanceOf(HttpTransportError);
  });
});

describe('createOnDemandFetcherFactory — webSocketDialer', () => {
  beforeEach(() => {
    initSocketDial(stubSocketDial);
  });
  afterEach(() => {
    resetSocketDialForTesting();
  });

  it('isolates malformed proxy configs to upstreams referencing them and routes direct_fetch through platform webSocketFetch when configured', async () => {
    const repo = new InMemoryRepo();
    await repo.proxies.insert({ id: 'p_bad', name: 'Bad', url: 'not-a-valid-proxy-uri', dialTimeoutSeconds: null });
    const fakeFetch = vi.fn(async () => new Response('denied', { status: 403 }));
    initFetch(fakeFetch, new Map(), { webSocketFetch: fakeFetch });

    const factory = createOnDemandFetcherFactory({ repo, runtimeLocation: 'HKG' });
    const badDialer = factory.webSocketDialer({ id: 'u_bad', proxyFallbackList: [{ id: 'p_bad' }] });
    await expect(badDialer('wss://api.openai.com/v1/responses')).rejects.toThrow(/malformed proxy p_bad/);

    const okDialer = factory.webSocketDialer({ id: 'u_ok', proxyFallbackList: [{ id: 'direct_fetch' }] });
    const err = await okDialer('wss://api.openai.com/v1/responses').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebSocketUpgradeRejectedError);
    expect((err as WebSocketUpgradeRejectedError).status).toBe(403);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });
});

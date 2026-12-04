import { describe, expect, it, vi } from 'vitest';

import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamSnapshot,
} from './test-fixtures.ts';
import { createGatewayServices } from '../../../../src/data-plane/pipelines/common/services.ts';
import { createLocalWebSearchService } from '../../../../src/data-plane/tools/web-search/service.ts';
import { createOnDemandFetcherFactory } from '../../../../src/dial/per-request.ts';
import { DumpAccumulator } from '../../../../src/dump/accumulator.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import type { ProxyConfig, SocketDial } from '@floway-dev/proxy';

const stubSocketDial: SocketDial = {
  connect: async () => { throw new Error('unused in unit test'); },
  startTls: async () => { throw new Error('unused in unit test'); },
};

describe('createOnDemandFetcherFactory & GatewayServices', () => {
  it('pays zero proxy DB RTT for direct-only upstreams and caches per upstream id', async () => {
    const repo = new InMemoryRepo();
    const listProxiesSpy = vi.spyOn(repo.proxies, 'list');
    const directCalls: string[] = [];

    const factory = createOnDemandFetcherFactory({
      repo,
      runtimeLocation: 'SJC',
      runDirectFetch: async url => {
        directCalls.push(url);
        return new Response('ok');
      },
      runDirectConnect: async () => new Response('direct-connect'),
      runProxied: async () => new Response('proxied'),
      socketDial: () => stubSocketDial,
    });

    const directUpstream = makeTestUpstreamSnapshot({
      id: 'up_direct',
      proxyFallbackList: [{ id: 'direct_fetch' }],
    });
    const f1 = factory.fetcher(directUpstream);
    const f2 = factory.fetcher(directUpstream);
    expect(f1).toBe(f2);

    const res = await f1('https://api.example.com/v1/test', { method: 'GET' });
    expect(await res.text()).toBe('ok');
    expect(directCalls).toEqual(['https://api.example.com/v1/test']);
    expect(listProxiesSpy).not.toHaveBeenCalled();
  });

  it('loads proxies lazily once, coalesces concurrent loads, and isolates malformed proxy rows', async () => {
    const repo = new InMemoryRepo();
    await repo.proxies.insert({ id: 'p_good', name: 'good', url: 'socks5://proxy.local:1080', dialTimeoutSeconds: 5 });
    await repo.proxies.insert({ id: 'p_bad', name: 'bad', url: 'not-a-valid-uri', dialTimeoutSeconds: null });
    const listProxiesSpy = vi.spyOn(repo.proxies, 'list');

    const proxiedHosts: string[] = [];
    const factory = createOnDemandFetcherFactory({
      repo,
      runtimeLocation: 'SJC',
      runDirectFetch: async () => new Response('direct'),
      runDirectConnect: async () => new Response('direct-connect'),
      runProxied: async (config: ProxyConfig) => {
        proxiedHosts.push(config.host);
        return new Response(`via-${config.host}`);
      },
      socketDial: () => stubSocketDial,
    });

    const goodUp = makeTestUpstreamSnapshot({ id: 'up_good', proxyFallbackList: [{ id: 'p_good' }] });
    const badUp = makeTestUpstreamSnapshot({ id: 'up_bad', proxyFallbackList: [{ id: 'p_bad' }] });

    const [r1, r2] = await Promise.all([
      factory.fetcher(goodUp)('https://api.example.com/1', { method: 'GET' }),
      factory.fetcher(goodUp)('https://api.example.com/2', { method: 'GET' }),
    ]);
    expect(await r1.text()).toBe('via-proxy.local');
    expect(await r2.text()).toBe('via-proxy.local');
    expect(proxiedHosts).toEqual(['proxy.local', 'proxy.local']);
    expect(listProxiesSpy).toHaveBeenCalledTimes(1);

    await expect(factory.fetcher(badUp)('https://api.example.com/bad', { method: 'GET' }))
      .rejects.toThrow('references malformed proxy p_bad');
    expect(listProxiesSpy).toHaveBeenCalledTimes(1);
  });

  it('isolates auxiliary fetches from HttpCapture & dial hooks while subRequestServices shares proxy catalog without parent dump', async () => {
    const repo = new InMemoryRepo();
    await repo.proxies.insert({ id: 'p1', name: 'p1', url: 'socks5://p1.local:1080', dialTimeoutSeconds: null });
    const listProxiesSpy = vi.spyOn(repo.proxies, 'list');

    const env = createTestPipelineEnv({ repo });
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/messages', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      1_700_000_000_000,
      () => {},
      false,
      undefined,
      { repo, dumpStore: env.bindings.dumpStore, dumpBroker: env.bindings.dumpBroker },
    );

    const services = createGatewayServices({
      auth: env.services.auth,
      startedAt: 1_700_000_000_000,
      runtimeLocation: 'LOCAL',
      bindings: env.bindings,
      dump,
      externalResourceFetcher: async () => new Response(null, { status: 404 }),
      fetcherOverrides: {
        runDirectFetch: async () => new Response('direct'),
        runDirectConnect: async () => new Response('connect'),
        runProxied: async () => new Response('proxied', { headers: { 'content-type': 'text/plain' } }),
        socketDial: () => stubSocketDial,
      },
    });

    const upstream = makeTestUpstreamSnapshot({ id: 'up_1', proxyFallbackList: [{ id: 'p1' }] });
    let dialHookCalls = 0;

    await services.withInferenceDialHook(
      () => { dialHookCalls += 1; },
      async () => {
        // Auxiliary fetch (no capture flag): neither fires dial hook nor records exchange.
        await (await services.fetcher(upstream)('https://auth.example.com/token', { method: 'POST' })).text();
        expect(dialHookCalls).toBe(0);
        expect(dump.http.exchanges).toHaveLength(0);

        // Inference fetch (`capture: true`): fires dial hook AND records exchange.
        await (await services.fetcher(upstream, { capture: true })('https://api.example.com/infer', { method: 'POST' })).text();
        expect(dialHookCalls).toBe(1);
        expect(dump.http.exchanges).toHaveLength(1);
      },
    );

    const sub = services.subRequestServices();
    expect(sub.dump).toBeNull();
    expect(sub.auth).toBe(services.auth);
    expect(sub.sidecarCodecFactory).toBe(services.sidecarCodecFactory);
    expect(sub.affinityCodec).toBe(services.affinityCodec);
    expect(sub.externalResourceFetcher).toBe(services.externalResourceFetcher);
    expect(sub.localWebSearch).toBe(services.localWebSearch);

    // Sub-request capture fetch does NOT touch parent dump AND reuses cached proxy catalog.
    await (await sub.fetcher(upstream, { capture: true })('https://api.example.com/sub', { method: 'POST' })).text();
    expect(dump.http.exchanges).toHaveLength(1);
    expect(listProxiesSpy).toHaveBeenCalledTimes(1);
  });

  it('LocalWebSearchService reads config and records usage against its explicit per-request repo', async () => {
    const repo = new InMemoryRepo();
    await repo.webSearchConfig.save({
      backend: 'tavily',
      tavily: { apiKey: 'tvly-test-key' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
    });

    const service = createLocalWebSearchService({ repo });
    const resolved = await service.resolveBackend();
    expect(resolved.type).toBe('enabled');
    if (resolved.type !== 'enabled') throw new Error('expected enabled backend');
    expect(resolved.backend).toBe('tavily');

    const result = await service.search({
      backend: {
        search: async () => ({
          type: 'ok',
          results: [{ source: 'https://example.com', title: 'Ex', content: [{ type: 'text', text: 'hello' }] }],
        }),
        fetchPage: async () => ({ type: 'ok', pages: [], failures: [] }),
      },
      backendName: 'tavily',
      keyId: 'key_ws',
      request: { query: 'floway' },
    });
    expect(result.type).toBe('ok');
    const usageRows = await repo.webSearchUsage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({ backend: 'tavily', keyId: 'key_ws', action: 'search', requests: 1 });
  });
});

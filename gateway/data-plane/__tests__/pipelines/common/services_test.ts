import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  affinityCodecFor,
  sidecarCodecFactoryFor,
} from '../../../src/pipelines/chat/common/index.ts';
import { createGatewayServices } from '../../../src/pipelines/common/services.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamSnapshot,
} from './test-fixtures.ts';
import { createOnDemandDialFactory } from '@floway-dev/gateway-dial';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { createLocalWebSearchService } from '@floway-dev/gateway-web-search';
import { directFetcher } from '@floway-dev/http';
import { compose, optional, required, secret } from '@floway-dev/pipeline';
import { initFetch, initSocketDial, type SocketDial } from '@floway-dev/platform';
import { resetSocketDialForTesting } from '@floway-dev/platform/testing';
import { runPipeline, withMockedFetch } from '@floway-dev/test-utils';
import {
  sendHttpStage,
  upstreamSpace,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const sendHttpPipeline = compose({
  name: 'test:services:send-http',
  spaces: [upstreamSpace],
  request: {
    upstream: required,
    'outbound.http.url': required,
    'outbound.http.method': required,
    'outbound.http.headers': required,
    'outbound.http.body': required,
  },
  response: {
    'outbound.http.response': required,
    'outbound.dialStartedAt': optional,
  },
  stages: [sendHttpStage],
});

const customRecord = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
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
  connect: async (host, port) => {
    throw new Error(`stub socket connect ${host}:${port}`);
  },
  startTls: async () => {
    throw new Error('stub socket startTls');
  },
};

afterEach(() => {
  initFetch(directFetcher);
  resetSocketDialForTesting();
});

describe('createOnDemandDialFactory & GatewayServices', () => {
  it('pays zero proxy DB RTT for direct-only upstreams and caches per upstream id', async () => {
    const repo = new InMemoryRepo();
    const listProxiesSpy = vi.spyOn(repo.proxies, 'list');
    const directCalls: string[] = [];

    const factory = createOnDemandDialFactory({
      repo,
      runtimeLocation: 'SJC',
    });

    const directUpstream = makeTestUpstreamSnapshot({
      id: 'up_direct',
      proxyFallbackList: [{ id: 'direct_fetch' }],
    });
    const f1 = factory.fetcher(directUpstream);
    const f2 = factory.fetcher(directUpstream);
    expect(f1).toBe(f2);

    await withMockedFetch(
      request => {
        directCalls.push(request.url);
        return new Response('ok');
      },
      async () => {
        const res = await f1('https://api.example.com/v1/test', { method: 'GET' });
        expect(await res.text()).toBe('ok');
      },
    );
    expect(directCalls).toEqual(['https://api.example.com/v1/test']);
    expect(listProxiesSpy).not.toHaveBeenCalled();
  });

  it('loads proxies lazily once, coalesces concurrent loads, and isolates malformed proxy rows', async () => {
    const repo = new InMemoryRepo();
    await saveUpstreamForTest(repo.upstreams, customRecord('up_good'));
    await repo.proxies.insert({ id: 'p_good', name: 'good', url: 'socks5://proxy.local:1080', dialTimeoutSeconds: 5 });
    await repo.proxies.insert({ id: 'p_bad', name: 'bad', url: 'not-a-valid-uri', dialTimeoutSeconds: null });
    const listProxiesSpy = vi.spyOn(repo.proxies, 'list');
    initSocketDial(stubSocketDial);

    const factory = createOnDemandDialFactory({
      repo,
      runtimeLocation: 'SJC',
    });

    const goodUp = makeTestUpstreamSnapshot({
      id: 'up_good',
      proxyFallbackList: [{ id: 'p_good' }, { id: 'direct_fetch' }],
    });
    const badUp = makeTestUpstreamSnapshot({
      id: 'up_bad',
      proxyFallbackList: [{ id: 'p_bad' }],
    });

    await withMockedFetch(
      request => new Response(`direct:${new URL(request.url).pathname}`),
      async () => {
        const [r1, r2] = await Promise.all([
          factory.fetcher(goodUp)('https://api.example.com/1', { method: 'GET' }),
          factory.fetcher(goodUp)('https://api.example.com/2', { method: 'GET' }),
        ]);
        expect(await r1.text()).toBe('direct:/1');
        expect(await r2.text()).toBe('direct:/2');
      },
    );
    expect(listProxiesSpy).toHaveBeenCalledTimes(1);

    await expect(factory.fetcher(badUp)('https://api.example.com/bad', { method: 'GET' }))
      .rejects.toThrow('references malformed proxy p_bad');
    expect(listProxiesSpy).toHaveBeenCalledTimes(1);
  });

  it('wires services.http = { fetcher, capture } isolating auxiliary fetches while sharing parent httpCapture with subRequestServices', async () => {
    const repo = new InMemoryRepo();
    await saveUpstreamForTest(repo.upstreams, customRecord('up_1'));
    await repo.proxies.insert({ id: 'p1', name: 'p1', url: 'socks5://p1.local:1080', dialTimeoutSeconds: null });
    const listProxiesSpy = vi.spyOn(repo.proxies, 'list');
    initSocketDial(stubSocketDial);

    const env = createTestPipelineEnv({ repo });
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/messages', headers: [] },
      1_700_000_000_000,
      { repo, dumpStore: env.bindings.dumpStore, dumpBroker: env.bindings.dumpBroker },
    );

    const services = createGatewayServices({
      auth: env.services.auth,
      startedAt: 1_700_000_000_000,
      runtimeLocation: 'LOCAL',
      bindings: env.bindings,
      dump,
      clientSignal: env.services.clientSignal,
      onAfterDrain: env.services.onAfterDrain,
      externalResourceFetcher: async () => new Response(null, { status: 404 }),
    });

    expect(services.http.capture).toBe(dump.httpCapture);

    const upstream = makeTestUpstreamSnapshot({
      id: 'up_1',
      proxyFallbackList: [{ id: 'p1' }, { id: 'direct_fetch' }],
    });

    await withMockedFetch(
      () => new Response('ok', { headers: { 'content-type': 'text/plain' } }),
      async () => {
        // Auxiliary fetch via services.http.fetcher never invokes capture.
        await (await services.http.fetcher(upstream)('https://auth.example.com/token', { method: 'POST' })).text();
        expect(dump.exchanges).toHaveLength(0);

        // Inference call via sendHttpStage records exchange and redacts Secret headers at rest.
        await runPipeline(
          sendHttpPipeline,
          {
            upstream,
            'outbound.http.url': 'https://api.example.com/infer',
            'outbound.http.method': 'POST',
            'outbound.http.headers': [['authorization', secret('Bearer upstream-secret')]],
            'outbound.http.body': { kind: 'none' },
          },
          services,
          {
            onResponse: async (res, host) => {
              expect(res['outbound.http.response'].ok).toBe(true);
              if (!res['outbound.http.response'].ok || res['outbound.http.response'].value.body === null) return;
              for await (const chunk of host.open(res['outbound.http.response'].value.body)) {
                expect(chunk.ok).toBe(true);
              }
            },
          },
        );
        expect(dump.exchanges).toHaveLength(1);
        expect(dump.exchanges[0]?.request.headers).toEqual([['authorization', '[redacted]']]);

        // Sub-request services omit parent dump metadata collector while sharing parent httpCapture and proxy catalog.
        const sub = services.subRequestServices();
        expect(sub.dump).toBeNull();
        expect(sub.http.capture).toBe(services.http.capture);
        expect(sub.auth).toBe(services.auth);
        expect(sidecarCodecFactoryFor(sub.auth)).toBe(sidecarCodecFactoryFor(services.auth));
        expect(affinityCodecFor(sub.auth)).toBe(affinityCodecFor(services.auth));
        expect(services.responsesSession?.prefixHasher).toBeDefined();
        expect(sub.responsesSession?.prefixHasher).toBe(services.responsesSession?.prefixHasher);
        expect(sub.externalResourceFetcher).toBe(services.externalResourceFetcher);
        expect(sub.localWebSearch).toBe(services.localWebSearch);

        await runPipeline(
          sendHttpPipeline,
          {
            upstream,
            'outbound.http.url': 'https://api.example.com/sub',
            'outbound.http.method': 'POST',
            'outbound.http.headers': [],
            'outbound.http.body': { kind: 'none' },
          },
          sub,
          {
            onResponse: async (res, host) => {
              expect(res['outbound.http.response'].ok).toBe(true);
              if (!res['outbound.http.response'].ok || res['outbound.http.response'].value.body === null) return;
              for await (const chunk of host.open(res['outbound.http.response'].value.body)) {
                expect(chunk.ok).toBe(true);
              }
            },
          },
        );
      },
    );

    expect(dump.exchanges).toHaveLength(2);
    expect(dump.exchanges[1]?.request.url).toBe('https://api.example.com/sub');
    expect(listProxiesSpy).toHaveBeenCalledTimes(1);

    const noDumpServices = createGatewayServices({
      auth: env.services.auth,
      startedAt: 1_700_000_000_000,
      runtimeLocation: 'LOCAL',
      bindings: env.bindings,
      dump: null,
      clientSignal: env.services.clientSignal,
      onAfterDrain: env.services.onAfterDrain,
    });
    expect(noDumpServices.subRequestServices().dump).toBeNull();
    expect(noDumpServices.subRequestServices().http.capture).toBeUndefined();
  });

  it('LocalWebSearchService reads config and records usage against its explicit per-request repo', async () => {
    const repo = new InMemoryRepo();
    await repo.webSearchConfig.save({
      backend: 'tavily',
      tavily: { apiKey: 'tvly-test-key' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      deepseek: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
    });

    const service = createLocalWebSearchService({ repo });
    await withMockedFetch(
      request => {
        expect(request.url).toBe('https://api.tavily.com/search');
        return Response.json({ results: [{ url: 'https://example.com', title: 'Ex', content: 'hello' }] });
      },
      async () => {
        const resolved = await service.resolveBackend();
        expect(resolved).toMatchObject({ type: 'enabled', backend: 'tavily' });
        const session = service.createSession({ apiKeyId: 'key_ws' });
        const result = await session.execute({
          operations: [{ id: 1, kind: 'search', query: 'Floway' }],
        }, new AbortController().signal);
        expect(result.outcomes).toMatchObject([{
          operationId: 1, status: 'ok', value: { hits: [{ title: 'Ex', content: [{ text: 'hello' }] }] },
        }]);
      },
    );
    const usageRows = await repo.webSearchUsage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({ backend: 'tavily', keyId: 'key_ws', action: 'search', requests: 1 });
  });
});

import { expect, test, vi } from 'vitest';

import { buildTestApiKey, createTestGatewayServices } from './helpers.ts';
import { createGatewayServices } from '../../../../src/data-plane/pipelines/common/services.ts';
import { DumpAccumulator } from '../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../src/dump/registry.ts';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../../../../src/tools/web-search/config.ts';
import { installDumpStubs } from '../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import { stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { Fetcher } from '@floway-dev/upstream';

test('fetcher resolves asynchronously on demand, caches per upstream id, and retries after factory failure', async () => {
  const upstreamA = stubUpstreamSnapshot({ id: 'up_a', kind: 'custom' });
  const upstreamB = stubUpstreamSnapshot({ id: 'up_b', kind: 'custom' });
  const innerA: Fetcher = async () => new Response('A');
  const innerB: Fetcher = async () => new Response('B');
  let failFirstB = true;

  const fetcherFactory = vi.fn(async (upstream: { readonly id: string }): Promise<Fetcher> => {
    if (upstream.id === 'up_a') return innerA;
    if (failFirstB) {
      failFirstB = false;
      throw new Error('transient proxy lookup failure');
    }
    return innerB;
  });

  const { services } = createTestGatewayServices({ fetcherFactory });

  const [a1, a2] = await Promise.all([services.fetcher(upstreamA), services.fetcher(upstreamA)]);
  expect(a1).toBe(innerA);
  expect(a2).toBe(innerA);
  expect(fetcherFactory).toHaveBeenCalledTimes(1);

  await expect(services.fetcher(upstreamB)).rejects.toThrow('transient proxy lookup failure');
  const b = await services.fetcher(upstreamB);
  expect(b).toBe(innerB);
  expect(fetcherFactory).toHaveBeenCalledTimes(3);
});

test('fetcher wraps resolved fetchers with dump.http.wrapFetcher when dump is active, and createSubRequestServices isolates dump', async () => {
  const repo = new InMemoryRepo();
  installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 0, streamError: null },
    new Uint8Array(),
    Date.now(),
    () => {},
    false,
    undefined,
    repo,
  );
  const upstream = stubUpstreamSnapshot({ id: 'up_dump', kind: 'custom' });
  const fetcherFactory = vi.fn(async (): Promise<Fetcher> => async () => new Response('ok', { status: 200 }));

  const services = createGatewayServices({
    repo,
    apiKey,
    subject: { id: 1, isAdmin: true },
    runtimeLocation: 'TEST',
    dump,
    fetcherFactory,
  });

  const wrapped = await services.fetcher(upstream);
  expect(await (await wrapped('https://example.test/v1/chat', { method: 'POST' })).text()).toBe('ok');
  expect(dump.http.exchanges).toHaveLength(1);
  expect(dump.http.exchanges[0]?.upstreamId).toBe('up_dump');

  const sub = services.createSubRequestServices();
  expect(sub.dump).toBeUndefined();
  expect(sub.repo).toBe(repo);
  expect(sub.auth.apiKey).toBe(apiKey);
  const subFetcher = await sub.fetcher(upstream);
  expect(await (await subFetcher('https://example.test/v1/sub', { method: 'POST' })).text()).toBe('ok');
  expect(dump.http.exchanges).toHaveLength(1);
});

test('responsesStore caches per run and rejects inconsistent storage preferences', () => {
  const { services } = createTestGatewayServices();
  const first = services.responsesStore(1000, true);
  const second = services.responsesStore(1000, undefined);
  expect(second).toBe(first);

  expect(() => services.responsesStore(1000, false)).toThrow(
    'OpenAI Responses stages changed the client storage preferences within one run',
  );
  expect(() => services.responsesStore(2000, true)).toThrow(
    'OpenAI Responses stages changed the client storage preferences within one run',
  );
});

test('localWebSearch reads configuration from the injected repo rather than global state', async () => {
  const { repo, services } = createTestGatewayServices();
  await repo.webSearchConfig.save({
    ...DEFAULT_WEB_SEARCH_CONFIG,
    passthroughOpenAiSearch: {
      ...DEFAULT_WEB_SEARCH_CONFIG.passthroughOpenAiSearch,
      enabled: false,
    },
  });
  expect(await services.localWebSearch.getBackend()).toMatchObject({ type: 'disabled' });
  expect((await services.localWebSearch.passthroughConfiguration()).enabled).toBe(false);
});

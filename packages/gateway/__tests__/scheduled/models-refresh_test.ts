import { afterEach, expect, test, vi } from 'vitest';

import { initRepo } from '../../src/repo/index.ts';
import { MODEL_CATALOG_REVISION } from '../../src/repo/models-cache-contract.ts';
import { scheduleModelsCacheRefreshes } from '../../src/scheduled/models-refresh.ts';
import { InMemoryRepo } from '../repo/memory.ts';
import { saveUpstreamForTest } from '../repo/upstreams.ts';
import { initSocketDial, resetSocketDialForTesting } from '@floway-dev/platform';
import { withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamRecord } from '@floway-dev/upstream';

afterEach(() => resetSocketDialForTesting());

const custom = (id: string, enabled: boolean): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  usageRefreshIntervalMinutes: 0,
  enabled,
  sortOrder: 0,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  config: {
    baseUrl: `https://${id}.example.com`,
    apiKey: 'key',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
  },
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 210,
});

test('scheduled maintenance submits enabled refreshes without waiting for model I/O', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  await saveUpstreamForTest(repo.upstreams, custom('enabled', true));
  await saveUpstreamForTest(repo.upstreams, custom('disabled', false));
  let resolveFetch: ((response: Response) => void) | null = null;
  const requested: string[] = [];

  await withMockedFetch(
    request => {
      requested.push(new URL(request.url).hostname);
      return new Promise<Response>(resolve => { resolveFetch = resolve; });
    },
    async () => {
      const background: Promise<unknown>[] = [];
      await scheduleModelsCacheRefreshes('TEST', promise => { background.push(promise); });

      expect(background).toHaveLength(1);
      await vi.waitFor(() => expect(requested).toEqual(['enabled.example.com']));
      expect((await repo.upstreams.getById('enabled'))?.modelsCache.fetchedAt).toBeNull();

      resolveFetch!(Response.json({ data: [{ id: 'enabled-public' }] }));
      await background[0];
      expect((await repo.upstreams.getById('enabled'))?.modelsCache).toMatchObject({
        revision: MODEL_CATALOG_REVISION,
        lastError: null,
      });
      expect((await repo.upstreamModels.listByUpstream('enabled')).map(entry => entry.model.id)).toEqual(['enabled-public']);
      expect((await repo.upstreams.getById('disabled'))?.modelsCache.fetchedAt).toBeNull();
    },
  );
});

test('one malformed upstream does not prevent later refreshes from being scheduled', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  // The scheduler visits upstreams in repository order, so the malformed row
  // has to sort first explicitly instead of relying on insertion order.
  await saveUpstreamForTest(repo.upstreams, { ...custom('malformed', true), sortOrder: 0, config: null });
  await saveUpstreamForTest(repo.upstreams, { ...custom('healthy', true), sortOrder: 1 });
  const background: Promise<unknown>[] = [];
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});

  try {
    await withMockedFetch(
      () => Response.json({ data: [{ id: 'healthy-model' }] }),
      async () => {
        await scheduleModelsCacheRefreshes('TEST', promise => { background.push(promise); });
        expect(background).toHaveLength(2);
        const settled = await Promise.allSettled(background);
        expect(settled.map(result => result.status)).toEqual(['rejected', 'fulfilled']);
      },
    );
  } finally {
    error.mockRestore();
  }

  expect((await repo.upstreamModels.listByUpstream('healthy')).map(entry => entry.model)).toMatchObject([{ id: 'healthy-model' }]);
});

test('locationless scheduled events still refresh colo-scoped-only egress policies via direct fallback', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  await repo.proxies.save({ id: 'bad-scoped', name: 'Bad scoped proxy', url: 'not a URL', dialTimeoutSeconds: null });
  await saveUpstreamForTest(repo.upstreams, { ...custom('scoped', true), proxyFallbackList: [{ id: 'bad-scoped', colos: ['HKG'] }] });
  await saveUpstreamForTest(repo.upstreams, {
    ...custom('global', true),
    proxyFallbackList: [
      { id: 'bad-scoped', colos: ['HKG'] },
      { id: 'direct_fetch' },
    ],
  });
  const blocked = new Error('connect rejected');
  const dialed: string[] = [];
  initSocketDial({
    connect: async host => {
      dialed.push(host);
      throw blocked;
    },
    startTls: async () => { throw new Error('unexpected startTls'); },
    shouldConnectErrorFallbackToFetch: error => error === blocked,
  });
  const background: Promise<unknown>[] = [];
  const requested: string[] = [];

  await withMockedFetch(
    request => {
      const host = new URL(request.url).hostname;
      requested.push(host);
      return Response.json({ data: [{ id: `${host.split('.')[0]}-model` }] });
    },
    async () => {
      await scheduleModelsCacheRefreshes(null, promise => { background.push(promise); });
      await Promise.all(background);
    },
  );

  expect(dialed).toEqual(['scoped.example.com']);
  expect(requested.toSorted()).toEqual(['global.example.com', 'scoped.example.com']);
  expect((await repo.upstreamModels.listByUpstream('scoped')).map(entry => entry.model.id)).toEqual(['scoped-model']);
  expect((await repo.upstreamModels.listByUpstream('global')).map(entry => entry.model.id)).toEqual(['global-model']);
});

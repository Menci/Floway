import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { scheduleModelsCacheRefreshes } from '../src/models-refresh.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { buildMockUpstreamRecord, mockModelsResponse } from '@floway-dev/gateway-runtime/testing';
import { initSocketDial } from '@floway-dev/platform';
import { resetSocketDialForTesting } from '@floway-dev/platform/testing';
import { withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamRecord } from '@floway-dev/upstream';
import {
  createMockUpstreamRegistration,
  installMockUpstreamRegistrations,
  withMockUpstreamRegistrations,
} from '@floway-dev/upstream/testing';

beforeEach(() => {
  installMockUpstreamRegistrations();
});

afterEach(() => resetSocketDialForTesting());

const mockUpstream = (id: string, enabled: boolean): UpstreamRecord => buildMockUpstreamRecord({
  id,
  name: id,
  enabled,
  config: {
    baseUrl: `https://${id}.example.com`,
    apiKey: 'key',
    endpoints: { openaiChatCompletions: {} },
    modelsFetch: { enabled: true },
  },
});

test('scheduled maintenance submits enabled refreshes without waiting for model I/O', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  await saveUpstreamForTest(repo.upstreams, mockUpstream('enabled', true));
  await saveUpstreamForTest(repo.upstreams, mockUpstream('disabled', false));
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

      resolveFetch!(Response.json(mockModelsResponse([{ id: 'enabled-public' }])));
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
  await saveUpstreamForTest(repo.upstreams, { ...mockUpstream('malformed', true), sortOrder: 0, config: null });
  await saveUpstreamForTest(repo.upstreams, { ...mockUpstream('healthy', true), sortOrder: 1 });
  const background: Promise<unknown>[] = [];
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const defaultCustom = createMockUpstreamRegistration({ kind: 'custom', catalogMode: 'hybrid' });

  try {
    await withMockUpstreamRegistrations([
      createMockUpstreamRegistration({
        kind: 'custom',
        catalogMode: 'hybrid',
        getModels: async (record, options) => {
          if (record.config === null) throw new Error('Invalid upstream config');
          return await defaultCustom.getModels(record, options);
        },
      }),
    ], async () => {
      await withMockedFetch(
        () => Response.json(mockModelsResponse([{ id: 'healthy-model' }])),
        async () => {
          await scheduleModelsCacheRefreshes('TEST', promise => { background.push(promise); });
          expect(background).toHaveLength(2);
          const settled = await Promise.allSettled(background);
          expect(settled.map(result => result.status)).toEqual(['rejected', 'fulfilled']);
        },
      );
    });
  } finally {
    error.mockRestore();
  }

  expect((await repo.upstreamModels.listByUpstream('healthy')).map(entry => entry.model)).toMatchObject([{ id: 'healthy-model' }]);
});

test('locationless scheduled events still refresh colo-scoped-only egress policies via direct fallback', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  await repo.proxies.save({ id: 'bad-scoped', name: 'Bad scoped proxy', url: 'not a URL', dialTimeoutSeconds: null });
  await saveUpstreamForTest(repo.upstreams, { ...mockUpstream('scoped', true), proxyFallbackList: [{ id: 'bad-scoped', colos: ['HKG'] }] });
  await saveUpstreamForTest(repo.upstreams, {
    ...mockUpstream('global', true),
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
      return Response.json(mockModelsResponse([{ id: `${host.split('.')[0]}-model` }]));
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

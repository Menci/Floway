import { afterEach, describe, expect, test, vi } from 'vitest';

import { syncCloudflarePluginsForRequest } from '../src/plugin-sync.ts';
import { initPluginManager, type PluginManager } from '@floway-dev/gateway-plugins';
import type { Repo } from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';

describe('syncCloudflarePluginsForRequest', () => {
  const withPluginLease = vi.fn(
    async <T>(
      _requirements: Readonly<Record<string, readonly string[]>> | undefined,
      _resolveBindings: () => { readonly repo: Repo; readonly fileStore: FileStore },
      fn: () => Promise<T>,
    ): Promise<T> => await fn(),
  );
  const fakeRepo = {} as Repo;
  const fakeFileStore = {} as FileStore;

  const installFakeManager = (): void => {
    withPluginLease.mockClear();
    initPluginManager({
      withPluginLease,
    } as unknown as PluginManager);
  };

  afterEach(() => {
    initPluginManager(null);
  });

  test.each([
    ['GET', '/api/health'],
    ['GET', '/favicon.ico'],
    ['GET', '/api/site-settings'],
    ['GET', '/api/runtime-info'],
    ['GET', '/api/plugins'],
    ['POST', '/api/plugins/validate'],
    ['GET', '/api/keys'],
    ['POST', '/api/keys'],
    ['PATCH', '/api/keys/key-1'],
    ['POST', '/auth/login'],
    ['GET', '/auth/me'],
    ['POST', '/api/upstreams'],
    ['POST', '/api/import'],
    ['GET', '/api/upstreams/blueprint'],
    ['GET', '/api/upstreams/blueprint?kind='],
    ['POST', '/api/upstreams/%E0%A4%A/oauth/start'],
  ])('reconciles without activating plugins for %s %s', async (method, path) => {
    installFakeManager();
    const res = await syncCloudflarePluginsForRequest(
      new Request(`https://example.test${path}`, { method }),
      fakeRepo,
      fakeFileStore,
      () => Promise.resolve('ok'),
    );

    expect(res).toBe('ok');
    expect(withPluginLease).toHaveBeenCalledOnce();
    expect(withPluginLease.mock.calls[0]?.[0]).toEqual({});
    expect(withPluginLease.mock.calls[0]?.[1]()).toEqual({ repo: fakeRepo, fileStore: fakeFileStore });
  });

  test.each([
    ['GET', '/api/upstreams/blueprint?kind=acme', 'acme'],
    ['POST', '/api/upstreams/copilot/oauth/device-login/start', 'copilot'],
    ['POST', '/api/upstreams/my%20vendor/actions/ping', 'my vendor'],
  ])('leases only the targeted kind for %s %s', async (method, path, expectedKind) => {
    installFakeManager();
    await syncCloudflarePluginsForRequest(
      new Request(`https://example.test${path}`, { method }),
      fakeRepo,
      fakeFileStore,
      () => Promise.resolve(undefined),
    );

    expect(withPluginLease).toHaveBeenCalledOnce();
    expect(withPluginLease.mock.calls[0]?.[0]).toEqual({ upstreams: [expectedKind] });
  });

  test.each([
    ['GET', '/api/upstreams'],
    ['GET', '/api/export'],
    ['POST', '/api/upstreams/upstream-123/list-models'],
    ['POST', '/v1/chat/completions'],
  ])('leases configured upstream kinds for %s %s', async (method, path) => {
    installFakeManager();
    await syncCloudflarePluginsForRequest(
      new Request(`https://example.test${path}`, { method }),
      fakeRepo,
      fakeFileStore,
      () => Promise.resolve(undefined),
    );

    expect(withPluginLease).toHaveBeenCalledOnce();
    expect(withPluginLease.mock.calls[0]?.[0]).toBeUndefined();
  });
});

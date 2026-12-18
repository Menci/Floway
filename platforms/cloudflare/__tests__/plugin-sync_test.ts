import { afterEach, describe, expect, test, vi } from 'vitest';

import { syncCloudflarePluginsForRequest } from '../src/plugin-sync.ts';
import { initPluginManager, type PluginManager } from '@floway-dev/gateway-plugins';
import type { Repo } from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';

describe('syncCloudflarePluginsForRequest', () => {
  const reconcileActivePlugins = vi.fn<PluginManager['reconcileActivePlugins']>(() => Promise.resolve());
  const syncActivePlugins = vi.fn<PluginManager['syncActivePlugins']>(() => Promise.resolve());
  const fakeRepo = {} as Pick<Repo, 'plugins' | 'upstreams'>;
  const fakeFileStore = {} as FileStore;

  const installFakeManager = (): void => {
    reconcileActivePlugins.mockClear();
    syncActivePlugins.mockClear();
    initPluginManager({
      reconcileActivePlugins,
      syncActivePlugins,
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
    await syncCloudflarePluginsForRequest(
      new Request(`https://example.test${path}`, { method }),
      fakeRepo,
      fakeFileStore,
    );

    expect(reconcileActivePlugins).toHaveBeenCalledOnce();
    expect(reconcileActivePlugins).toHaveBeenCalledWith(fakeRepo);
    expect(syncActivePlugins).not.toHaveBeenCalled();
  });

  test.each([
    ['GET', '/api/upstreams/blueprint?kind=acme', 'acme'],
    ['POST', '/api/upstreams/copilot/oauth/device-login/start', 'copilot'],
    ['POST', '/api/upstreams/my%20vendor/actions/ping', 'my vendor'],
  ])('activates only the targeted kind for %s %s', async (method, path, expectedKind) => {
    installFakeManager();
    await syncCloudflarePluginsForRequest(
      new Request(`https://example.test${path}`, { method }),
      fakeRepo,
      fakeFileStore,
    );

    expect(syncActivePlugins).toHaveBeenCalledOnce();
    expect(syncActivePlugins).toHaveBeenCalledWith(fakeRepo, fakeFileStore, {
      requiredKinds: [expectedKind],
    });
    expect(reconcileActivePlugins).not.toHaveBeenCalled();
  });

  test.each([
    ['GET', '/api/upstreams'],
    ['GET', '/api/export'],
    ['POST', '/api/upstreams/upstream-123/list-models'],
    ['POST', '/v1/chat/completions'],
  ])('syncs configured upstream kinds for %s %s', async (method, path) => {
    installFakeManager();
    await syncCloudflarePluginsForRequest(
      new Request(`https://example.test${path}`, { method }),
      fakeRepo,
      fakeFileStore,
    );

    expect(syncActivePlugins).toHaveBeenCalledOnce();
    expect(syncActivePlugins).toHaveBeenCalledWith(fakeRepo, fakeFileStore);
    expect(reconcileActivePlugins).not.toHaveBeenCalled();
  });
});

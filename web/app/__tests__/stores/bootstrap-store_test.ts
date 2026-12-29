import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useBootstrapStore } from '../../src/stores/bootstrap-store';

const reset = () => useBootstrapStore.setState({ siteName: null, runtime: null, singleSignOn: null });

beforeEach(reset);
afterEach(() => vi.unstubAllGlobals());

it('leaves the built-in branding in place when the read fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'unavailable' }, { status: 500 })));

  const result = await useBootstrapStore.getState().load();

  expect(result.error?.message).toBe('unavailable');
  expect(useBootstrapStore.getState().siteName).toBeNull();
  expect(useBootstrapStore.getState().runtime).toBeNull();
  expect(useBootstrapStore.getState().singleSignOn).toBeNull();
});

it('reads bootstrap metadata once per page load and caches siteName, runtime, and singleSignOn', async () => {
  const fetch = vi.fn(async () => Response.json({
    site_name: 'Team Gateway',
    runtime: { kind: 'cloudflare', runtimeLocation: 'SJC' },
    single_sign_on: null,
  }));
  vi.stubGlobal('fetch', fetch);

  await useBootstrapStore.getState().load();
  const second = await useBootstrapStore.getState().load();

  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useBootstrapStore.getState().siteName).toBe('Team Gateway');
  expect(useBootstrapStore.getState().runtime).toEqual({ kind: 'cloudflare', runtimeLocation: 'SJC' });
  expect(useBootstrapStore.getState().singleSignOn).toBeNull();
  expect(second.data).toEqual({
    site_name: 'Team Gateway',
    runtime: { kind: 'cloudflare', runtimeLocation: 'SJC' },
    single_sign_on: null,
  });
});

it('still reads the sign-in options after a name was saved without a read, and refresh reloads updated offers', async () => {
  const singleSignOn = { provider_name: 'Authentik', start_url: 'https://floway.example/auth/oidc/start' };
  const runtime = { kind: 'node' as const, runtimeLocation: 'LOCAL' };
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ site_name: 'Team Gateway', runtime, single_sign_on: null }))
    .mockResolvedValueOnce(Response.json({ site_name: 'Team Gateway', runtime, single_sign_on: singleSignOn }));
  vi.stubGlobal('fetch', fetch);

  useBootstrapStore.getState().setSiteName('Team Gateway');
  await useBootstrapStore.getState().load();
  expect(useBootstrapStore.getState().singleSignOn).toBeNull();

  await useBootstrapStore.getState().refresh();
  expect(useBootstrapStore.getState().singleSignOn).toEqual(singleSignOn);
  expect(fetch).toHaveBeenCalledTimes(2);
});

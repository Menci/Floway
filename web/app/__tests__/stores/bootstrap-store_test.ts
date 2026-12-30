import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useBootstrapStore } from '../../src/stores/bootstrap-store';

const reset = () => useBootstrapStore.setState({
  siteName: null,
  publicOrigin: null,
  runtime: null,
  passkey: null,
  singleSignOn: null,
});

beforeEach(reset);
afterEach(() => vi.unstubAllGlobals());

it('leaves the built-in branding in place when the read fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'unavailable' }, { status: 500 })));

  const result = await useBootstrapStore.getState().load();

  expect(result.error?.message).toBe('unavailable');
  expect(useBootstrapStore.getState().siteName).toBeNull();
  expect(useBootstrapStore.getState().publicOrigin).toBeNull();
  expect(useBootstrapStore.getState().runtime).toBeNull();
  expect(useBootstrapStore.getState().passkey).toBeNull();
  expect(useBootstrapStore.getState().singleSignOn).toBeNull();
});

it('reads bootstrap metadata once per page load and caches siteName, publicOrigin, runtime, passkey, and singleSignOn', async () => {
  const fetch = vi.fn(async () => Response.json({
    site_name: 'Team Gateway',
    public_origin: 'https://floway.example',
    runtime: { kind: 'cloudflare', runtimeLocation: 'SJC' },
    passkey: { rpId: 'floway.example' },
    single_sign_on: null,
  }));
  vi.stubGlobal('fetch', fetch);

  await useBootstrapStore.getState().load();
  const second = await useBootstrapStore.getState().load();

  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useBootstrapStore.getState().siteName).toBe('Team Gateway');
  expect(useBootstrapStore.getState().publicOrigin).toBe('https://floway.example');
  expect(useBootstrapStore.getState().runtime).toEqual({ kind: 'cloudflare', runtimeLocation: 'SJC' });
  expect(useBootstrapStore.getState().passkey).toEqual({ rpId: 'floway.example' });
  expect(useBootstrapStore.getState().singleSignOn).toBeNull();
  expect(second.data).toEqual({
    site_name: 'Team Gateway',
    public_origin: 'https://floway.example',
    runtime: { kind: 'cloudflare', runtimeLocation: 'SJC' },
    passkey: { rpId: 'floway.example' },
    single_sign_on: null,
  });
});

it('reloads updated sign-in offers and publicOrigin on refresh', async () => {
  const singleSignOn = { providerName: 'Authentik', startUrl: 'https://floway.example/auth/oidc/start' };
  const runtime = { kind: 'node' as const, runtimeLocation: 'LOCAL' };
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({
      site_name: 'Team Gateway',
      public_origin: null,
      runtime,
      passkey: null,
      single_sign_on: null,
    }))
    .mockResolvedValueOnce(Response.json({
      site_name: 'Team Gateway',
      public_origin: 'https://floway.example',
      runtime,
      passkey: { rpId: 'floway.example' },
      single_sign_on: singleSignOn,
    }));
  vi.stubGlobal('fetch', fetch);

  await useBootstrapStore.getState().load();
  expect(useBootstrapStore.getState().singleSignOn).toBeNull();
  expect(useBootstrapStore.getState().passkey).toBeNull();

  await useBootstrapStore.getState().refresh();
  expect(useBootstrapStore.getState().publicOrigin).toBe('https://floway.example');
  expect(useBootstrapStore.getState().passkey).toEqual({ rpId: 'floway.example' });
  expect(useBootstrapStore.getState().singleSignOn).toEqual(singleSignOn);
  expect(fetch).toHaveBeenCalledTimes(2);
});

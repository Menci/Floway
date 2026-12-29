import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useBootstrapStore } from '../../src/stores/bootstrap-store';

const reset = () => useBootstrapStore.setState({ siteName: null, runtime: null, loaded: false });

beforeEach(reset);
afterEach(() => vi.unstubAllGlobals());

it('leaves the built-in branding in place when the read fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'unavailable' }, { status: 500 })));

  const result = await useBootstrapStore.getState().load();

  expect(result.error?.message).toBe('unavailable');
  expect(useBootstrapStore.getState().siteName).toBeNull();
  expect(useBootstrapStore.getState().runtime).toBeNull();
  expect(useBootstrapStore.getState().loaded).toBe(false);
});

it('reads bootstrap metadata once per page load and caches siteName and runtime', async () => {
  const fetch = vi.fn(async () => Response.json({
    site_name: 'Team Gateway',
    runtime: { kind: 'cloudflare', runtimeLocation: 'SJC' },
  }));
  vi.stubGlobal('fetch', fetch);

  await useBootstrapStore.getState().load();
  const second = await useBootstrapStore.getState().load();

  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useBootstrapStore.getState().siteName).toBe('Team Gateway');
  expect(useBootstrapStore.getState().runtime).toEqual({ kind: 'cloudflare', runtimeLocation: 'SJC' });
  expect(second.data).toEqual({
    site_name: 'Team Gateway',
    runtime: { kind: 'cloudflare', runtimeLocation: 'SJC' },
  });
});

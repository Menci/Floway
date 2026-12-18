import { describe, expect, test } from 'vitest';

import { createCloudflarePluginSdkAssetStore, type AssetsFetcher } from '../src/plugin-sdk-assets.ts';

describe('createCloudflarePluginSdkAssetStore', () => {
  test('reads bundled SDK assets from ASSETS binding, rejects SPA HTML fallbacks and traversal, and propagates non-404 errors', async () => {
    const requestedUrls: string[] = [];
    const assets: AssetsFetcher = {
      fetch: async input => {
        const url = input instanceof Request ? input.url : String(input);
        requestedUrls.push(url);
        if (url === 'https://assets.internal/api/plugins/sdk/meta.json') {
          return new Response('{"version":"0.0.0-abcd1234"}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === 'https://assets.internal/api/plugins/sdk/tarballs/floway-plugin-sdk-abcd1234-00112233.tgz') {
          return new Response(new Uint8Array([0x1f, 0x8b, 0x08]), {
            status: 200,
            headers: { 'content-type': 'application/gzip' },
          });
        }
        if (url === 'https://assets.internal/api/plugins/sdk/missing.json') {
          return new Response('<!doctype html><html><body>SPA</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (url === 'https://assets.internal/api/plugins/sdk/broken.json') {
          return new Response('Upstream failure', { status: 503 });
        }
        return new Response('Not Found', { status: 404 });
      },
    };

    const store = createCloudflarePluginSdkAssetStore(assets);

    const meta = await store.readAsset('meta.json');
    expect(new TextDecoder().decode(meta!)).toBe('{"version":"0.0.0-abcd1234"}');

    const tarball = await store.readAsset('/tarballs/floway-plugin-sdk-abcd1234-00112233.tgz');
    expect(tarball).toEqual(new Uint8Array([0x1f, 0x8b, 0x08]));

    expect(await store.readAsset('missing.json')).toBeNull();
    expect(await store.readAsset('gone.json')).toBeNull();
    await expect(store.readAsset('broken.json')).rejects.toThrow(/HTTP 503/);
    expect(await store.readAsset('')).toBeNull();
    expect(await store.readAsset('../secret')).toBeNull();
    expect(await store.readAsset('tarballs\\bad.tgz')).toBeNull();

    expect(requestedUrls).toEqual([
      'https://assets.internal/api/plugins/sdk/meta.json',
      'https://assets.internal/api/plugins/sdk/tarballs/floway-plugin-sdk-abcd1234-00112233.tgz',
      'https://assets.internal/api/plugins/sdk/missing.json',
      'https://assets.internal/api/plugins/sdk/gone.json',
      'https://assets.internal/api/plugins/sdk/broken.json',
    ]);
  });
});

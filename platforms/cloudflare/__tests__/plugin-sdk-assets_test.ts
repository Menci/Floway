import { describe, expect, test } from 'vitest';

import { createCloudflarePluginSdkAssetStore, type AssetsFetcher } from '../src/plugin-sdk-assets.ts';

const trackedResponse = (
  payload: string | Uint8Array,
  init: ResponseInit,
  onCancel: () => void,
): Response => {
  const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
    cancel() {
      onCancel();
    },
  });
  return new Response(stream, init);
};

describe('createCloudflarePluginSdkAssetStore', () => {
  test('reads bundled SDK assets from ASSETS binding, cancels unread streams on 404/5xx/HTML fallback, and blocks unsafe paths', async () => {
    const requestedUrls: string[] = [];
    const canceledPaths: string[] = [];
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
        if (url === 'https://assets.internal/api/plugins/sdk/tarballs/foo..bar.tgz') {
          return new Response(new Uint8Array([0x01, 0x02]), {
            status: 200,
            headers: { 'content-type': 'application/gzip' },
          });
        }
        if (url === 'https://assets.internal/api/plugins/sdk/missing.json') {
          return trackedResponse(
            '<!doctype html><html><body>SPA</body></html>',
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
            () => canceledPaths.push('html-fallback'),
          );
        }
        if (url === 'https://assets.internal/api/plugins/sdk/broken.json') {
          return trackedResponse(
            'Upstream failure',
            { status: 503 },
            () => canceledPaths.push('http-503'),
          );
        }
        return trackedResponse(
          'Not Found',
          { status: 404 },
          () => canceledPaths.push('http-404'),
        );
      },
    };

    const store = createCloudflarePluginSdkAssetStore(assets);

    const meta = await store.readAsset('meta.json');
    expect(new TextDecoder().decode(meta!)).toBe('{"version":"0.0.0-abcd1234"}');

    const tarball = await store.readAsset('tarballs/floway-plugin-sdk-abcd1234-00112233.tgz');
    expect(tarball).toEqual(new Uint8Array([0x1f, 0x8b, 0x08]));

    const dotted = await store.readAsset('tarballs/foo..bar.tgz');
    expect(dotted).toEqual(new Uint8Array([0x01, 0x02]));

    expect(await store.readAsset('missing.json')).toBeNull();
    expect(await store.readAsset('gone.json')).toBeNull();
    await expect(store.readAsset('broken.json')).rejects.toThrow(/HTTP 503/);

    expect(await store.readAsset('')).toBeNull();
    expect(await store.readAsset('/tarballs/floway-plugin-sdk-abcd1234-00112233.tgz')).toBeNull();
    expect(await store.readAsset('../secret')).toBeNull();
    expect(await store.readAsset('%2e%2e/secret')).toBeNull();
    expect(await store.readAsset('tarballs\\bad.tgz')).toBeNull();
    expect(await store.readAsset('meta.json?v=1')).toBeNull();
    expect(await store.readAsset('meta.json#frag')).toBeNull();
    expect(await store.readAsset('meta.json\0.txt')).toBeNull();

    expect(canceledPaths).toEqual(['html-fallback', 'http-404', 'http-503']);
    expect(requestedUrls).toEqual([
      'https://assets.internal/api/plugins/sdk/meta.json',
      'https://assets.internal/api/plugins/sdk/tarballs/floway-plugin-sdk-abcd1234-00112233.tgz',
      'https://assets.internal/api/plugins/sdk/tarballs/foo..bar.tgz',
      'https://assets.internal/api/plugins/sdk/missing.json',
      'https://assets.internal/api/plugins/sdk/gone.json',
      'https://assets.internal/api/plugins/sdk/broken.json',
    ]);
  });
});

import type { PluginSdkAssetStore } from '@floway-dev/gateway-runtime';

export interface AssetsFetcher {
  fetch: (input: RequestInfo | URL) => Promise<Response>;
}

const SDK_ASSET_ORIGIN = 'https://assets.internal/api/plugins/sdk/';

export const createCloudflarePluginSdkAssetStore = (assets: AssetsFetcher): PluginSdkAssetStore => ({
  async readAsset(relPath: string): Promise<Uint8Array | null> {
    const normalized = relPath.replace(/^\/+/, '');
    if (normalized.length === 0 || normalized.includes('..') || normalized.includes('\\')) {
      return null;
    }
    const response = await assets.fetch(new Request(`${SDK_ASSET_ORIGIN}${normalized}`));
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Unexpected Cloudflare ASSETS response (HTTP ${response.status}) for "${normalized}"`);
    }
    const contentType = response.headers.get('content-type') ?? '';
    // Workers Static Assets uses `not_found_handling: "single-page-application"`,
    // so missing files under `/api/plugins/sdk/*` return 200 with `index.html`.
    if (contentType.toLowerCase().includes('text/html')) {
      return null;
    }
    return new Uint8Array(await response.arrayBuffer());
  },
});

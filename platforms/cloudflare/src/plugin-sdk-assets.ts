import { isValidPluginSdkAssetPath } from '@floway-dev/gateway-plugins-shared';
import type { PluginSdkAssetStore } from '@floway-dev/gateway-runtime';

export interface AssetsFetcher {
  fetch: (input: RequestInfo | URL) => Promise<Response>;
}

const SDK_ASSET_ORIGIN = 'https://assets.internal/api/plugins/sdk/';

export const createCloudflarePluginSdkAssetStore = (assets: AssetsFetcher): PluginSdkAssetStore => ({
  async readAsset(relPath: string): Promise<Uint8Array | null> {
    if (!isValidPluginSdkAssetPath(relPath)) return null;
    const response = await assets.fetch(new Request(`${SDK_ASSET_ORIGIN}${relPath}`));
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Unexpected Cloudflare ASSETS response (HTTP ${response.status}) for "${relPath}"`);
    }
    return new Uint8Array(await response.arrayBuffer());
  },
});

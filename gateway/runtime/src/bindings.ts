import type { Context } from 'hono';

import type { DumpBroker, DumpStore } from '@floway-dev/gateway-dump';
import type { Repo } from '@floway-dev/gateway-repo';
import type { ExternalResourceFetcher, FileStore, ImageProcessor } from '@floway-dev/platform';

export interface PluginSdkAssetStore {
  readonly readAsset: (relPath: string) => Promise<Uint8Array | null>;
}

// Platform-provided runtime services resolved per host or request and read by
// gateway control-plane and data-plane handlers. Owned by `gateway/runtime` so
// platform entrypoints and gateway packages share a single runtime boundary.
export interface GatewayRuntimeBindings {
  readonly repo: Repo;
  readonly fileStore: FileStore;
  readonly imageProcessor: ImageProcessor;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly dumpStore: DumpStore;
  readonly dumpBroker: DumpBroker;
  readonly pluginSdkAssets?: PluginSdkAssetStore;
}

export type GatewayRuntimeBindingsResolver = (c: Context) => GatewayRuntimeBindings;

let resolver: GatewayRuntimeBindingsResolver | null = null;

export const initGatewayRuntimeBindingsResolver = (fn: GatewayRuntimeBindingsResolver): void => {
  resolver = fn;
};

export const gatewayRuntimeBindingsFromContext = (c: Context): GatewayRuntimeBindings => {
  if (!resolver) throw new Error('GatewayRuntimeBindings resolver not initialized — call initGatewayRuntimeBindingsResolver() at platform startup');
  return resolver(c);
};

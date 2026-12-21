import type {
  HostImportFn,
  PluginModule,
} from '@floway-dev/gateway-plugins-shared';

export interface PluginServerLoadInput {
  readonly pluginId: string;
  readonly sha256: string;
  readonly source: string;
  readonly hostImport: HostImportFn;
}

// Runtime-injected server module loader keeping `gateway/plugins/runtime`
// free of deployment-specific imports.
export interface PluginServerLoader {
  loadServerModule(input: PluginServerLoadInput): Promise<PluginModule>;
  evictServerModule(pluginId: string, sha256: string): Promise<void> | void;
}

let currentLoader: PluginServerLoader | null = null;

export const initPluginServerLoader = (loader: PluginServerLoader): void => {
  currentLoader = loader;
};

export const getPluginServerLoader = (): PluginServerLoader => {
  if (currentLoader === null) {
    throw new Error('PluginServerLoader not initialized — call initPluginServerLoader() first');
  }
  return currentLoader;
};

export const resetPluginServerLoaderForTesting = (): void => {
  currentLoader = null;
};

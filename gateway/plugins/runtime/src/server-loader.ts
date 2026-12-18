import type {
  HostImportFn,
  PluginBaseContext,
  PluginModule,
} from '@floway-dev/gateway-plugins-shared';
import { initPluginsSupportedResolver } from '@floway-dev/gateway-runtime';

export type ServerPluginModule<TContext extends PluginBaseContext = PluginBaseContext> = PluginModule<TContext>;

export interface PluginServerLoadInput {
  readonly pluginId: string;
  readonly sha256: string;
  readonly source: string;
  readonly hostImport: HostImportFn;
}

// Runtime-injected server module loader keeping `gateway/plugins/runtime`
// free of deployment-specific imports.
export interface PluginServerLoader {
  loadServerModule(input: PluginServerLoadInput): Promise<ServerPluginModule>;
  evictServerModule?(pluginId: string, sha256: string): Promise<void> | void;
}

let currentLoader: PluginServerLoader | null = null;

export const initPluginServerLoader = (loader: PluginServerLoader | null): void => {
  currentLoader = loader;
  initPluginsSupportedResolver(() => currentLoader !== null);
};

export const getPluginServerLoader = (): PluginServerLoader | null => currentLoader;

export const requirePluginServerLoader = (): PluginServerLoader => {
  if (currentLoader === null) {
    throw new Error('PluginServerLoader not initialized — call initPluginServerLoader() first');
  }
  return currentLoader;
};

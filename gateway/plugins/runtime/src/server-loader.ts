import type {
  HostImportFn,
  PluginContext,
  PluginModule,
} from '@floway-dev/gateway-plugins-shared';
import type { AnyUpstreamControlPlaneRegistration } from '@floway-dev/upstream-control-plane';

export type ServerPluginContext = PluginContext<AnyUpstreamControlPlaneRegistration>;
export type ServerPluginModule = PluginModule<AnyUpstreamControlPlaneRegistration>;

export interface PluginServerLoadInput {
  readonly pluginId: string;
  readonly sha256: string;
  readonly source: string;
  readonly hostImport: HostImportFn;
}

// Runtime-injected server module loader keeping `gateway/plugins/runtime`
// free of deployment-specific imports. Setting `maxActivePlugins` enables lazy
// on-demand activation and bounded LRU eviction on memory-constrained runtimes
// such as Cloudflare Workers.
export interface PluginServerLoader {
  readonly maxActivePlugins?: number;
  loadServerModule(input: PluginServerLoadInput): Promise<ServerPluginModule>;
}

let currentLoader: PluginServerLoader | null = null;

export const initPluginServerLoader = (loader: PluginServerLoader | null): void => {
  currentLoader = loader;
};

export const getPluginServerLoader = (): PluginServerLoader | null => currentLoader;

export const requirePluginServerLoader = (): PluginServerLoader => {
  if (!currentLoader) {
    throw new Error('PluginServerLoader not initialized - call initPluginServerLoader() first');
  }
  return currentLoader;
};

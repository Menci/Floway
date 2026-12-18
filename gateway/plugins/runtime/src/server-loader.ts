import type {
  HostImportFn,
  PluginContext,
  PluginModule,
} from '@floway-dev/gateway-plugins-shared';
import { initPluginsSupportedResolver } from '@floway-dev/gateway-runtime';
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
// free of deployment-specific imports. Loaders on memory-constrained runtimes
// (such as Cloudflare Workers) set `maxActivePlugins` and `evict` so
// `PluginManager` bounds live plugin count with an LRU cache.
export interface PluginServerLoader {
  readonly maxActivePlugins?: number;
  loadServerModule(input: PluginServerLoadInput): Promise<ServerPluginModule>;
  evict?(pluginId: string): void;
}

let currentLoader: PluginServerLoader | null = null;

export const initPluginServerLoader = (loader: PluginServerLoader | null): void => {
  currentLoader = loader;
  initPluginsSupportedResolver(() => currentLoader !== null);
};

export const getPluginServerLoader = (): PluginServerLoader | null => currentLoader;

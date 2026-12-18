import type { ServerPluginModule } from './types.ts';
import type { HostImportFn } from '@floway-dev/gateway-plugins-shared';
import { initPluginsSupportedResolver } from '@floway-dev/gateway-runtime';

export interface PluginServerLoadInput {
  readonly pluginId: string;
  readonly sha256: string;
  readonly entryPath: string;
  readonly source: string;
  readonly hostImport: HostImportFn;
}

// Deployment-portable server module loader contract. Platform entrypoints
// inject their runtime-specific implementation (Node native ESM file loader,
// future Cloudflare `sval` loader) so `gateway/plugins/runtime` stays free of
// deployment-specific imports.
export interface PluginServerLoader {
  readonly runtimeKind: 'node' | 'cloudflare-sval';
  loadServerModule(input: PluginServerLoadInput): Promise<ServerPluginModule>;
}

let currentLoader: PluginServerLoader | null = null;

export const initPluginServerLoader = (loader: PluginServerLoader | null): void => {
  currentLoader = loader;
  initPluginsSupportedResolver(() => currentLoader !== null);
};

export const getPluginServerLoader = (): PluginServerLoader | null => currentLoader;

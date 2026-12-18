import Sval from 'sval';

import { HOST_SERVER_MODULES } from './host-modules.ts';
import type { PluginServerLoader, PluginServerLoadInput, ServerPluginModule } from './server-loader.ts';
import {
  createHostImport,
  instantiatePluginFactory,
  type HostImportFn,
} from '@floway-dev/gateway-plugins-shared';
import type { AnyUpstreamControlPlaneRegistration } from '@floway-dev/upstream-control-plane';

// Cloudflare Workers isolates have a 128 MiB heap ceiling; bounding active
// interpreted plugins keeps parsed ASTs and closures well within budget.
export const DEFAULT_SVAL_MAX_ACTIVE_PLUGINS = 3;

export interface SvalPluginServerLoaderOptions {
  readonly maxActivePlugins?: number;
  readonly maxCachedModules?: number;
}

export interface SvalPluginServerLoader extends PluginServerLoader {
  readonly maxActivePlugins: number;
  readonly cachedModuleCount: number;
  evict(pluginId: string): void;
  clearCacheForTesting(): void;
}

// Evaluates a compiled plugin server module inside the patched ES6+ `sval`
// interpreter without calling the exported factory function. Suitable both for
// runtime loading and offline SDK checks where live host modules are absent.
export const evaluateServerModuleExportWithSval = (
  pluginId: string,
  source: string,
): Readonly<Record<string, unknown>> => {
  const interpreter = new Sval({
    ecmaVer: 'latest',
    sourceType: 'module',
    sandBox: false,
  });
  interpreter.run(source);
  const exported = interpreter.exports as Record<string, unknown>;
  if (typeof exported.default !== 'function') {
    throw new Error(`Plugin "${pluginId}" server entry must default-export a factory function`);
  }
  return exported;
};

export const evaluateServerPluginWithSval = (
  input: Omit<PluginServerLoadInput, 'sha256'>,
): ServerPluginModule => {
  const exported = evaluateServerModuleExportWithSval(input.pluginId, input.source);
  return instantiatePluginFactory<AnyUpstreamControlPlaneRegistration>(
    'server',
    input.pluginId,
    exported,
    input.hostImport,
  );
};

export const createDefaultSvalHostImport = (): HostImportFn =>
  createHostImport(HOST_SERVER_MODULES);

export const createSvalPluginServerLoader = (
  options: SvalPluginServerLoaderOptions = {},
): SvalPluginServerLoader => {
  const maxActivePlugins = options.maxActivePlugins ?? DEFAULT_SVAL_MAX_ACTIVE_PLUGINS;
  const maxCachedModules = options.maxCachedModules ?? maxActivePlugins;
  if (!Number.isInteger(maxActivePlugins) || maxActivePlugins < 1) {
    throw new Error(`maxActivePlugins must be a positive integer, got ${maxActivePlugins}`);
  }
  if (!Number.isInteger(maxCachedModules) || maxCachedModules < 1) {
    throw new Error(`maxCachedModules must be a positive integer, got ${maxCachedModules}`);
  }

  const cache = new Map<string, ServerPluginModule>();

  return {
    maxActivePlugins,
    get cachedModuleCount() {
      return cache.size;
    },
    loadServerModule({ pluginId, sha256, source, hostImport }): Promise<ServerPluginModule> {
      const key = `${pluginId}:${sha256}`;
      const cached = cache.get(key);
      if (cached !== undefined) {
        cache.delete(key);
        cache.set(key, cached);
        return Promise.resolve(cached);
      }

      try {
        const loaded = evaluateServerPluginWithSval({ pluginId, source, hostImport });
        cache.set(key, loaded);
        while (cache.size > maxCachedModules) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey === undefined) break;
          cache.delete(oldestKey);
        }
        return Promise.resolve(loaded);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    evict(pluginId: string): void {
      const prefix = `${pluginId}:`;
      for (const key of [...cache.keys()]) {
        if (key.startsWith(prefix)) cache.delete(key);
      }
    },
    clearCacheForTesting(): void {
      cache.clear();
    },
  };
};

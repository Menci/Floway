import Sval from 'sval';

import { HOST_SERVER_IMPORT } from './host-modules.ts';
import type { PluginServerLoader, PluginServerLoadInput, ServerPluginModule } from './server-loader.ts';
import { instantiatePluginFactory } from '@floway-dev/gateway-plugins-shared';
import type { AnyUpstreamControlPlaneRegistration } from '@floway-dev/upstream-control-plane';

export { HOST_SERVER_IMPORT };

// Cloudflare Workers caps each isolate at 128 MB of memory; bounding active
// interpreted plugins keeps parsed ASTs and closures within budget.
// https://developers.cloudflare.com/workers/platform/limits/#memory
const DEFAULT_SVAL_MAX_ACTIVE_PLUGINS = 3;

export interface SvalPluginServerLoaderOptions {
  readonly maxActivePlugins?: number;
}

export interface SvalPluginServerLoader extends PluginServerLoader {
  readonly maxActivePlugins: number;
}

export const evaluateServerModuleExportWithSval = (
  pluginId: string,
  source: string,
): Readonly<Record<string, unknown>> => {
  const interpreter = new Sval({
    ecmaVer: 'latest',
    sourceType: 'module',
    sandBox: false,
  });
  const result: unknown = interpreter.run(source);
  if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
    void Promise.resolve(result).catch(() => {});
    throw new Error(`Plugin "${pluginId}" server entry must not use top-level await`);
  }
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

export const createSvalPluginServerLoader = (
  options: SvalPluginServerLoaderOptions = {},
): SvalPluginServerLoader => {
  const maxActivePlugins = options.maxActivePlugins ?? DEFAULT_SVAL_MAX_ACTIVE_PLUGINS;
  if (!Number.isInteger(maxActivePlugins) || maxActivePlugins < 1) {
    throw new RangeError(`maxActivePlugins must be a positive integer, got ${maxActivePlugins}`);
  }

  return {
    maxActivePlugins,
    async loadServerModule({ pluginId, source, hostImport }): Promise<ServerPluginModule> {
      return evaluateServerPluginWithSval({ pluginId, source, hostImport });
    },
  };
};

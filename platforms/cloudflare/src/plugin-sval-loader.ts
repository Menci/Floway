import Sval from 'sval';

import type {
  PluginServerLoader,
  PluginServerLoadInput,
} from '@floway-dev/gateway-plugins';
import {
  instantiatePluginFactory,
  type PluginModule,
} from '@floway-dev/gateway-plugins-shared';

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
): PluginModule => {
  const exported = evaluateServerModuleExportWithSval(input.pluginId, input.source);
  return instantiatePluginFactory(
    'server',
    input.pluginId,
    exported,
    input.hostImport,
  );
};

export const createSvalPluginServerLoader = (): PluginServerLoader => ({
  async loadServerModule({ pluginId, source, hostImport }): Promise<PluginModule> {
    return evaluateServerPluginWithSval({ pluginId, source, hostImport });
  },
  evictServerModule() {},
});

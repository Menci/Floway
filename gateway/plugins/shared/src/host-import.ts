// Host module injection contract shared between server and browser plugin
// loaders: every compiled plugin entry exports
// `export default (__flowayImport) => pluginModule` and resolves every host
// dependency exclusively through `__flowayImport(specifier)`.
//
// Plugins ALWAYS adapt to the host; only the specifiers explicitly listed here
// are exposed to plugins, and the host may change or remove symbols freely.

import type { PluginSide } from './compat.ts';

export type HostImportFn = (specifier: string) => Readonly<Record<string, unknown>>;

export type PluginFactory<TModule = unknown> = (hostImport: HostImportFn) => TModule;

export interface PluginContext<TUpstream> {
  readonly pluginId: string;
  readonly registerUpstream: (registration: TUpstream) => void;
}

export interface PluginModule<TUpstream> {
  readonly setup: (ctx: PluginContext<TUpstream>) => void | Promise<void>;
}

export const createHostImport = (
  modules: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): HostImportFn => specifier => {
  if (!Object.hasOwn(modules, specifier)) {
    throw new Error(`Disallowed host module import: "${specifier}"`);
  }
  return modules[specifier]!;
};

export const instantiatePluginFactory = <TUpstream>(
  side: PluginSide,
  pluginId: string,
  mod: unknown,
  hostImport: HostImportFn,
): PluginModule<TUpstream> => {
  const factory = (mod as { default?: unknown } | null)?.default;
  if (typeof factory !== 'function') {
    throw new Error(`Plugin "${pluginId}" ${side} entry must default-export a factory function`);
  }
  const pluginModule = (factory as PluginFactory<unknown>)(hostImport);
  if (
    typeof pluginModule !== 'object'
    || pluginModule === null
    || typeof (pluginModule as { setup?: unknown }).setup !== 'function'
  ) {
    throw new Error(`Plugin "${pluginId}" ${side} factory must return an object with a setup(ctx) function`);
  }
  return pluginModule as PluginModule<TUpstream>;
};

export const HOST_SERVER_MODULE_SPECIFIERS = [
  '@floway-dev/gateway-repo',
  '@floway-dev/gateway-runtime',
  '@floway-dev/http',
  '@floway-dev/json-shared',
  '@floway-dev/pipeline',
  '@floway-dev/platform',
  '@floway-dev/pricing',
  '@floway-dev/protocols/anthropic-messages',
  '@floway-dev/protocols/common',
  '@floway-dev/protocols/decision',
  '@floway-dev/protocols/gemini-generate-content',
  '@floway-dev/protocols/openai-alpha-search',
  '@floway-dev/protocols/openai-audio',
  '@floway-dev/protocols/openai-chat-completions',
  '@floway-dev/protocols/openai-completions',
  '@floway-dev/protocols/openai-embeddings',
  '@floway-dev/protocols/openai-images',
  '@floway-dev/protocols/openai-responses',
  '@floway-dev/protocols/rerank',
  '@floway-dev/translate',
  '@floway-dev/translate/decision',
  '@floway-dev/translate/images',
  '@floway-dev/translate/lowering',
  '@floway-dev/translate/rerank',
  '@floway-dev/upstream',
  '@floway-dev/upstream-control-plane',
  '@floway-dev/upstream-shared',
  'hono',
  'hono/client',
  'zod',
] as const;

export type HostServerModuleSpecifier = (typeof HOST_SERVER_MODULE_SPECIFIERS)[number];

export const HOST_SERVER_MODULE_SPECIFIER_SET: ReadonlySet<string> = new Set(HOST_SERVER_MODULE_SPECIFIERS);

export const HOST_WEB_MODULE_SPECIFIERS = [
  '@floway-dev/pricing',
  '@floway-dev/upstream-shared',
  '@floway-dev/upstream-web',
  '@floway-dev/web-i18n',
  '@floway-dev/web-lib',
  '@floway-dev/web-ui',
  '@floway-dev/web-ui/markdown',
  '@floway-dev/web-winui',
  'hono/client',
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-hook-form',
  'zod',
] as const;

export type HostWebModuleSpecifier = (typeof HOST_WEB_MODULE_SPECIFIERS)[number];

export const HOST_WEB_MODULE_SPECIFIER_SET: ReadonlySet<string> = new Set(HOST_WEB_MODULE_SPECIFIERS);

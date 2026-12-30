// Host module injection contract shared between server and browser plugin
// loaders: every compiled plugin entry exports
// `export default (__flowayImport) => pluginModule` and resolves every host
// dependency exclusively through `__flowayImport(specifier)`.
//
// Exposed host modules are classified into two explicit levels:
// - `'standard'`: preferred, lower-friction surface for plugin authors. This
//   is NOT a stability or backwards-compatibility guarantee — Floway core
//   evolves freely and never retains legacy shims for `'standard'` modules.
// - `'internal'`: deeper host implementation modules that churn with internal
//   refactors. Plugins may still import them, but must explicitly declare each
//   specifier under `internalHostModules` in `floway.plugin.ts`.

import type { PluginSide } from './report.ts';

export type HostModuleLevel = 'standard' | 'internal';

export type HostImportFn = (specifier: string) => Readonly<Record<string, unknown>>;

export interface PluginBaseContext {
  readonly pluginId: string;
}

export interface PluginModule<TContext extends PluginBaseContext = PluginBaseContext> {
  readonly setup: (ctx: TContext) => void | Promise<void>;
}

export const freezeHostModules = <Specifier extends string>(
  modules: Readonly<Record<Specifier, Readonly<Record<string, unknown>>>>,
): Readonly<Record<Specifier, Readonly<Record<string, unknown>>>> => {
  const frozen = {} as Record<Specifier, Readonly<Record<string, unknown>>>;
  for (const key of Object.keys(modules) as Specifier[]) {
    frozen[key] = Object.freeze({ ...modules[key] });
  }
  return Object.freeze(frozen);
};

export const createHostImport = (
  modules: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): HostImportFn => specifier => {
  if (!Object.hasOwn(modules, specifier)) {
    throw new Error(`Disallowed host module import: "${specifier}"`);
  }
  return modules[specifier]!;
};

export const instantiatePluginFactory = <TContext extends PluginBaseContext = PluginBaseContext>(
  side: PluginSide,
  pluginId: string,
  mod: unknown,
  hostImport: HostImportFn,
): PluginModule<TContext> => {
  const factory = (mod as { default?: unknown } | null)?.default;
  if (typeof factory !== 'function') {
    throw new Error(`Plugin "${pluginId}" ${side} entry must default-export a factory function`);
  }
  const pluginModule = (factory as (hostImport: HostImportFn) => unknown)(hostImport);
  if (
    typeof pluginModule !== 'object'
    || pluginModule === null
    || typeof (pluginModule as { setup?: unknown }).setup !== 'function'
  ) {
    throw new Error(`Plugin "${pluginId}" ${side} factory must return an object with a setup(ctx) function`);
  }
  return pluginModule as PluginModule<TContext>;
};

export const HOST_SERVER_MODULE_LEVELS = {
  '@floway-dev/gateway-repo': 'internal',
  '@floway-dev/gateway-runtime': 'internal',
  '@floway-dev/http': 'internal',
  '@floway-dev/json-shared': 'standard',
  '@floway-dev/pipeline': 'standard',
  '@floway-dev/platform': 'internal',
  '@floway-dev/pricing': 'standard',
  '@floway-dev/protocols/anthropic-messages': 'standard',
  '@floway-dev/protocols/common': 'standard',
  '@floway-dev/protocols/decision': 'standard',
  '@floway-dev/protocols/gemini-generate-content': 'standard',
  '@floway-dev/protocols/openai-alpha-search': 'standard',
  '@floway-dev/protocols/openai-audio': 'standard',
  '@floway-dev/protocols/openai-chat-completions': 'standard',
  '@floway-dev/protocols/openai-completions': 'standard',
  '@floway-dev/protocols/openai-embeddings': 'standard',
  '@floway-dev/protocols/openai-images': 'standard',
  '@floway-dev/protocols/openai-responses': 'standard',
  '@floway-dev/protocols/rerank': 'standard',
  '@floway-dev/translate': 'standard',
  '@floway-dev/translate/decision': 'standard',
  '@floway-dev/translate/images': 'standard',
  '@floway-dev/translate/lowering': 'standard',
  '@floway-dev/translate/rerank': 'standard',
  '@floway-dev/upstream': 'standard',
  '@floway-dev/upstream/client-profiles': 'standard',
  '@floway-dev/upstream-control-plane': 'standard',
  '@floway-dev/upstream-shared': 'standard',
  hono: 'standard',
  'hono/client': 'standard',
  zod: 'standard',
} as const satisfies Record<string, HostModuleLevel>;

export type HostServerModuleSpecifier = keyof typeof HOST_SERVER_MODULE_LEVELS;

export type HostServerInternalModuleSpecifier = {
  [K in HostServerModuleSpecifier]: (typeof HOST_SERVER_MODULE_LEVELS)[K] extends 'internal' ? K : never;
}[HostServerModuleSpecifier];

const filterSpecifiersByLevel = <T extends string>(
  table: Readonly<Record<string, HostModuleLevel>>,
  specifiers: readonly string[],
  level: HostModuleLevel,
): readonly T[] =>
  specifiers.filter((specifier): specifier is T => table[specifier] === level);

export const HOST_SERVER_MODULE_SPECIFIERS = Object.keys(
  HOST_SERVER_MODULE_LEVELS,
) as readonly HostServerModuleSpecifier[];

export const HOST_SERVER_INTERNAL_MODULE_SPECIFIERS: readonly HostServerInternalModuleSpecifier[] =
  filterSpecifiersByLevel(HOST_SERVER_MODULE_LEVELS, HOST_SERVER_MODULE_SPECIFIERS, 'internal');

export const HOST_WEB_MODULE_LEVELS = {
  '@floway-dev/pricing': 'standard',
  '@floway-dev/upstream-shared': 'standard',
  '@floway-dev/upstream-web': 'standard',
  '@floway-dev/web-i18n': 'standard',
  '@floway-dev/web-lib': 'standard',
  '@floway-dev/web-ui': 'standard',
  '@floway-dev/web-ui/markdown': 'standard',
  '@floway-dev/web-winui': 'standard',
  'hono/client': 'standard',
  react: 'standard',
  'react/jsx-runtime': 'standard',
  'react-dom': 'standard',
  'react-hook-form': 'standard',
  zod: 'standard',
} as const satisfies Record<string, HostModuleLevel>;

export type HostWebModuleSpecifier = keyof typeof HOST_WEB_MODULE_LEVELS;

export type HostWebInternalModuleSpecifier = {
  [K in HostWebModuleSpecifier]: (typeof HOST_WEB_MODULE_LEVELS)[K] extends 'internal' ? K : never;
}[HostWebModuleSpecifier];

export const HOST_WEB_MODULE_SPECIFIERS = Object.keys(
  HOST_WEB_MODULE_LEVELS,
) as readonly HostWebModuleSpecifier[];

export const HOST_WEB_INTERNAL_MODULE_SPECIFIERS: readonly HostWebInternalModuleSpecifier[] =
  filterSpecifiersByLevel(HOST_WEB_MODULE_LEVELS, HOST_WEB_MODULE_SPECIFIERS, 'internal');

export const getHostModuleLevel = (
  side: PluginSide,
  specifier: string,
): HostModuleLevel | null => {
  const table: Readonly<Record<string, HostModuleLevel>> = side === 'server'
    ? HOST_SERVER_MODULE_LEVELS
    : HOST_WEB_MODULE_LEVELS;
  return Object.hasOwn(table, specifier) ? table[specifier]! : null;
};

export const getHostModuleLevelAnySide = (specifier: string): HostModuleLevel | null => {
  const serverLevel = getHostModuleLevel('server', specifier);
  const webLevel = getHostModuleLevel('web', specifier);
  if (serverLevel === 'internal' || webLevel === 'internal') return 'internal';
  return serverLevel ?? webLevel;
};

export const isInternalHostModule = (side: PluginSide, specifier: string): boolean =>
  getHostModuleLevel(side, specifier) === 'internal';

export const getHostModuleSpecifiersByLevel = (
  side: PluginSide,
  level: HostModuleLevel,
): readonly string[] => {
  const specifiers: readonly string[] = side === 'server'
    ? HOST_SERVER_MODULE_SPECIFIERS
    : HOST_WEB_MODULE_SPECIFIERS;
  return specifiers.filter(specifier => getHostModuleLevel(side, specifier) === level);
};

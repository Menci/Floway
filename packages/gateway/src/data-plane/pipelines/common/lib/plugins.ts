import { assembleGatewayEntries, type GatewayEntries } from '../../http.ts';
import type {
  UpstreamKind,
  UpstreamOperation,
  UpstreamPipeline,
  UpstreamPlugin,
  UpstreamServices,
} from '@floway-dev/upstream';

let mountedPlugins: readonly UpstreamPlugin[] | null = null;
let mountedPluginsByKind: ReadonlyMap<UpstreamKind, UpstreamPlugin> | null = null;
let mountedEntries: GatewayEntries | null = null;

export const pluginsByKind = (
  plugins: readonly UpstreamPlugin[],
): ReadonlyMap<UpstreamKind, UpstreamPlugin> => {
  const byKind = new Map<UpstreamKind, UpstreamPlugin>();
  for (const plugin of plugins) {
    if (byKind.has(plugin.kind)) {
      throw new TypeError(`Duplicate upstream plugin kind "${plugin.kind}"`);
    }
    byKind.set(plugin.kind, plugin);
  }
  return byKind;
};

export const initUpstreamPlugins = (plugins: readonly UpstreamPlugin[]): void => {
  const byKind = pluginsByKind(plugins);
  const frozen = Object.freeze([...plugins]);
  const entries = assembleGatewayEntries(frozen);
  mountedPlugins = frozen;
  mountedPluginsByKind = byKind;
  mountedEntries = entries;
};

export const getUpstreamPlugins = (): readonly UpstreamPlugin[] => {
  if (mountedPlugins === null) {
    throw new Error('Upstream plugins not initialized — call initUpstreamPlugins() first');
  }
  return mountedPlugins;
};

export const getGatewayEntries = (): GatewayEntries => {
  if (mountedEntries === null) {
    throw new Error('Upstream plugins not initialized — call initUpstreamPlugins() first');
  }
  return mountedEntries;
};

export const findMountedUpstreamPlugin = (kind: UpstreamKind): UpstreamPlugin | undefined =>
  mountedPluginsByKind?.get(kind);

export const operationTargetsFor = <Op extends UpstreamOperation>(
  plugins: readonly UpstreamPlugin[],
  operation: Op,
): Readonly<Record<string, UpstreamPipeline<Op, UpstreamServices>>> => {
  const byKind = pluginsByKind(plugins);
  const targets: Record<string, UpstreamPipeline<Op, UpstreamServices>> = {};
  for (const [kind, plugin] of byKind) {
    const pipeline = plugin.pipelines[operation];
    if (pipeline !== undefined) targets[kind] = pipeline;
  }
  return Object.freeze(targets);
};

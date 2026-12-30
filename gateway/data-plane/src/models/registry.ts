import type {
  ModelsCatalogFormatter,
  ModelsCatalogRequestContext,
  ModelsCatalogTransform,
} from './contracts.ts';
import type { PublicModel } from '@floway-dev/gateway-contracts';
import type { PluginServerContext } from '@floway-dev/plugin-contracts';

interface ModelsCatalogTransformRegistration {
  readonly id: string;
  readonly order: number;
  readonly transform: ModelsCatalogTransform;
}

interface ModelsCatalogFormatterRegistration {
  readonly id: string;
  readonly order: number;
  readonly formatter: ModelsCatalogFormatter;
}

interface ModelsCatalogTransformEntry extends ModelsCatalogTransformRegistration {
  readonly pluginContext: PluginServerContext;
}

interface ModelsCatalogFormatterEntry extends ModelsCatalogFormatterRegistration {
  readonly pluginContext: PluginServerContext;
}

interface ModelsCatalogPluginOverlay extends Pick<PluginServerContext, 'kv' | 'files'> {
  readonly transforms: readonly ModelsCatalogTransformRegistration[];
  readonly formatters: readonly ModelsCatalogFormatterRegistration[];
}

export type ModelsCatalogRequestContextFactory = (
  pluginContext: PluginServerContext,
) => ModelsCatalogRequestContext;

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareEntries = <T extends { readonly order: number; readonly id: string }>(left: T, right: T): number =>
  left.order < right.order
    ? -1
    : left.order > right.order
      ? 1
      : compareCodeUnits(left.id, right.id);

const createContributionChannel = <TEntry extends { readonly id: string; readonly order: number }>() => {
  const byPlugin = new Map<string, readonly TEntry[]>();
  let sorted: readonly TEntry[] = [];

  const rebuild = (): void => {
    const entries: TEntry[] = [];
    for (const pluginEntries of byPlugin.values()) entries.push(...pluginEntries);
    entries.sort(compareEntries);
    sorted = entries;
  };

  const clear = (pluginId: string): boolean => {
    if (!byPlugin.delete(pluginId)) return false;
    rebuild();
    return true;
  };

  return {
    list: (): readonly TEntry[] => sorted,
    replace(pluginId: string, entries: readonly TEntry[]): boolean {
      if (entries.length === 0) return clear(pluginId);
      byPlugin.set(pluginId, entries);
      rebuild();
      return true;
    },
    clear,
    reset(): void {
      byPlugin.clear();
      sorted = [];
    },
  };
};

const transformChannel = createContributionChannel<ModelsCatalogTransformEntry>();
const formatterChannel = createContributionChannel<ModelsCatalogFormatterEntry>();

export const modelsCatalogRegistry = {
  listTransforms: (): readonly ModelsCatalogTransformEntry[] => transformChannel.list(),
  listFormatters: (): readonly ModelsCatalogFormatterEntry[] => formatterChannel.list(),
  setPluginOverlay(pluginId: string, overlay: ModelsCatalogPluginOverlay): boolean {
    const pluginContext: PluginServerContext = {
      pluginId,
      kv: overlay.kv,
      files: overlay.files,
    };
    const transformsChanged = transformChannel.replace(
      pluginId,
      overlay.transforms.map(entry => ({ ...entry, pluginContext })),
    );
    const formattersChanged = formatterChannel.replace(
      pluginId,
      overlay.formatters.map(entry => ({ ...entry, pluginContext })),
    );
    return transformsChanged || formattersChanged;
  },
  clearPluginOverlay(pluginId: string): boolean {
    const transformsChanged = transformChannel.clear(pluginId);
    const formattersChanged = formatterChannel.clear(pluginId);
    return transformsChanged || formattersChanged;
  },
};

export const resetModelsCatalogRegistryForTesting = (): void => {
  transformChannel.reset();
  formatterChannel.reset();
};

export const applyModelsCatalogTransforms = async (
  models: PublicModel[],
  createRequestContext: ModelsCatalogRequestContextFactory,
): Promise<PublicModel[]> => {
  const transforms = transformChannel.list();
  if (transforms.length === 0) return models;
  let current: readonly PublicModel[] = models;
  for (const entry of transforms) {
    const next = await entry.transform(current, createRequestContext(entry.pluginContext));
    if (!Array.isArray(next)) {
      throw new Error(`Models catalog transform "${entry.id}" must return an array of models`);
    }
    current = next;
  }
  return [...current];
};

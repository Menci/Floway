import type {
  ModelsCatalogFilter,
  ModelsCatalogFormatter,
  ModelsCatalogRequestContext,
} from './contracts.ts';
import type { PublicModel } from '@floway-dev/gateway-contracts';

interface ModelsCatalogFilterEntry {
  readonly id: string;
  readonly order: number;
  readonly filter: ModelsCatalogFilter;
}

interface ModelsCatalogFormatterEntry {
  readonly id: string;
  readonly order: number;
  readonly formatter: ModelsCatalogFormatter;
}

interface ModelsCatalogPluginOverlay {
  readonly filters: readonly ModelsCatalogFilterEntry[];
  readonly formatters: readonly ModelsCatalogFormatterEntry[];
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareEntries = <T extends { readonly order: number; readonly id: string }>(left: T, right: T): number =>
  left.order < right.order
    ? -1
    : left.order > right.order
      ? 1
      : compareCodeUnits(left.id, right.id);

const createContributionChannel = <TEntry extends { readonly id: string; readonly order: number }>(
  kindLabel: 'filter' | 'formatter',
) => {
  const byPlugin = new Map<string, readonly TEntry[]>();
  const ownerById = new Map<string, string>();
  let sorted: readonly TEntry[] = [];

  const rebuild = (): void => {
    const entries: TEntry[] = [];
    for (const pluginEntries of byPlugin.values()) entries.push(...pluginEntries);
    entries.sort(compareEntries);
    sorted = entries;
  };

  return {
    list: (): readonly TEntry[] => sorted,
    getOwner: (id: string): string | null => ownerById.get(id) ?? null,
    validate(pluginId: string, entries: readonly TEntry[]): void {
      const seen = new Set<string>();
      for (const entry of entries) {
        if (seen.has(entry.id)) {
          throw new Error(`Plugin "${pluginId}" registers duplicate models catalog ${kindLabel} "${entry.id}"`);
        }
        const existingOwner = ownerById.get(entry.id);
        if (existingOwner !== undefined && existingOwner !== pluginId) {
          throw new Error(
            `Models catalog ${kindLabel} "${entry.id}" from plugin "${pluginId}" conflicts with plugin "${existingOwner}"`,
          );
        }
        seen.add(entry.id);
      }
    },
    replace(pluginId: string, entries: readonly TEntry[]): boolean {
      const previous = byPlugin.get(pluginId);
      if (previous !== undefined) {
        for (const entry of previous) ownerById.delete(entry.id);
      }
      if (entries.length === 0) {
        if (previous === undefined) return false;
        byPlugin.delete(pluginId);
        rebuild();
        return true;
      }
      const copy = [...entries];
      byPlugin.set(pluginId, copy);
      for (const entry of copy) ownerById.set(entry.id, pluginId);
      rebuild();
      return true;
    },
    clear(pluginId: string): boolean {
      const previous = byPlugin.get(pluginId);
      if (previous === undefined) return false;
      for (const entry of previous) ownerById.delete(entry.id);
      byPlugin.delete(pluginId);
      rebuild();
      return true;
    },
    reset(): void {
      byPlugin.clear();
      ownerById.clear();
      sorted = [];
    },
  };
};

const filterChannel = createContributionChannel<ModelsCatalogFilterEntry>('filter');
const formatterChannel = createContributionChannel<ModelsCatalogFormatterEntry>('formatter');

export const modelsCatalogRegistry = {
  listFilters: (): readonly ModelsCatalogFilterEntry[] => filterChannel.list(),
  listFormatters: (): readonly ModelsCatalogFormatterEntry[] => formatterChannel.list(),
  setPluginOverlay(pluginId: string, overlay: ModelsCatalogPluginOverlay): boolean {
    filterChannel.validate(pluginId, overlay.filters);
    formatterChannel.validate(pluginId, overlay.formatters);
    const filtersChanged = filterChannel.replace(pluginId, overlay.filters);
    const formattersChanged = formatterChannel.replace(pluginId, overlay.formatters);
    return filtersChanged || formattersChanged;
  },
  clearPluginOverlay(pluginId: string): boolean {
    const filtersChanged = filterChannel.clear(pluginId);
    const formattersChanged = formatterChannel.clear(pluginId);
    return filtersChanged || formattersChanged;
  },
  getFilterPluginOwner: (id: string): string | null => filterChannel.getOwner(id),
  getFormatterPluginOwner: (id: string): string | null => formatterChannel.getOwner(id),
};

export const resetModelsCatalogRegistryForTesting = (): void => {
  filterChannel.reset();
  formatterChannel.reset();
};

export const applyModelsCatalogFilters = async (
  models: readonly PublicModel[],
  createRequestContext: () => ModelsCatalogRequestContext,
): Promise<PublicModel[]> => {
  let current: readonly PublicModel[] = models;
  for (const entry of filterChannel.list()) {
    const next = await entry.filter(current, createRequestContext());
    if (!Array.isArray(next)) {
      throw new Error(`Models catalog filter "${entry.id}" must return an array of models`);
    }
    current = next;
  }
  return [...current];
};

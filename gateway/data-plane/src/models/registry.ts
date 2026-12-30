import type {
  ModelsCatalogFilter,
  ModelsCatalogFormatter,
  ModelsCatalogRequestContext,
  PublicModel,
  PublicModelsResponse,
} from './contracts.ts';
import {
  apiKeyFromContext,
  userFromContext,
  type AuthedContext,
} from '@floway-dev/gateway-runtime';

export type {
  ModelsCatalogFilter,
  ModelsCatalogFormatter,
  ModelsCatalogRequestContext,
};

export interface ModelsCatalogFilterEntry {
  readonly id: string;
  readonly order: number;
  readonly filter: ModelsCatalogFilter;
}

export interface ModelsCatalogFormatterEntry {
  readonly id: string;
  readonly order: number;
  readonly formatter: ModelsCatalogFormatter;
}

export interface ModelsCatalogPluginOverlay {
  readonly filters: readonly ModelsCatalogFilterEntry[];
  readonly formatters: readonly ModelsCatalogFormatterEntry[];
}

export interface ModelsCatalogRegistry {
  listFilters(): readonly ModelsCatalogFilterEntry[];
  listFormatters(): readonly ModelsCatalogFormatterEntry[];
  setPluginOverlay(pluginId: string, overlay: ModelsCatalogPluginOverlay): boolean;
  clearPluginOverlay(pluginId: string): boolean;
  getFilterPluginOwner(id: string): string | null;
  getFormatterPluginOwner(id: string): string | null;
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareEntries = <T extends { readonly order: number; readonly id: string }>(left: T, right: T): number =>
  left.order < right.order
    ? -1
    : left.order > right.order
      ? 1
      : compareCodeUnits(left.id, right.id);

const sameFilterEntries = (
  left: readonly ModelsCatalogFilterEntry[],
  right: readonly ModelsCatalogFilterEntry[],
): boolean =>
  left.length === right.length && left.every((entry, index) => {
    const other = right[index]!;
    return entry.id === other.id && entry.order === other.order && entry.filter === other.filter;
  });

const sameFormatterEntries = (
  left: readonly ModelsCatalogFormatterEntry[],
  right: readonly ModelsCatalogFormatterEntry[],
): boolean =>
  left.length === right.length && left.every((entry, index) => {
    const other = right[index]!;
    return entry.id === other.id && entry.order === other.order && entry.formatter === other.formatter;
  });

const createModelsCatalogRegistry = (): {
  readonly registry: ModelsCatalogRegistry;
  resetForTesting(): void;
} => {
  const overlays = new Map<string, ModelsCatalogPluginOverlay>();
  const filterOwnerById = new Map<string, string>();
  const formatterOwnerById = new Map<string, string>();
  let sortedFilters: readonly ModelsCatalogFilterEntry[] = [];
  let sortedFormatters: readonly ModelsCatalogFormatterEntry[] = [];

  const rebuildSorted = (): void => {
    const filters: ModelsCatalogFilterEntry[] = [];
    const formatters: ModelsCatalogFormatterEntry[] = [];
    for (const overlay of overlays.values()) {
      filters.push(...overlay.filters);
      formatters.push(...overlay.formatters);
    }
    filters.sort(compareEntries);
    formatters.sort(compareEntries);
    sortedFilters = filters;
    sortedFormatters = formatters;
  };

  const clearPluginOverlay = (pluginId: string): boolean => {
    const previous = overlays.get(pluginId);
    if (previous === undefined) return false;
    for (const entry of previous.filters) filterOwnerById.delete(entry.id);
    for (const entry of previous.formatters) formatterOwnerById.delete(entry.id);
    overlays.delete(pluginId);
    rebuildSorted();
    return true;
  };

  const registry: ModelsCatalogRegistry = {
    listFilters: () => sortedFilters,
    listFormatters: () => sortedFormatters,
    setPluginOverlay(pluginId, overlay) {
      const seenFilterIds = new Set<string>();
      for (const entry of overlay.filters) {
        if (seenFilterIds.has(entry.id)) {
          throw new Error(`Plugin "${pluginId}" registers duplicate models catalog filter "${entry.id}"`);
        }
        const existingOwner = filterOwnerById.get(entry.id);
        if (existingOwner !== undefined && existingOwner !== pluginId) {
          throw new Error(
            `Models catalog filter "${entry.id}" from plugin "${pluginId}" conflicts with plugin "${existingOwner}"`,
          );
        }
        seenFilterIds.add(entry.id);
      }

      const seenFormatterIds = new Set<string>();
      for (const entry of overlay.formatters) {
        if (seenFormatterIds.has(entry.id)) {
          throw new Error(`Plugin "${pluginId}" registers duplicate models catalog formatter "${entry.id}"`);
        }
        const existingOwner = formatterOwnerById.get(entry.id);
        if (existingOwner !== undefined && existingOwner !== pluginId) {
          throw new Error(
            `Models catalog formatter "${entry.id}" from plugin "${pluginId}" conflicts with plugin "${existingOwner}"`,
          );
        }
        seenFormatterIds.add(entry.id);
      }

      if (overlay.filters.length === 0 && overlay.formatters.length === 0) {
        return clearPluginOverlay(pluginId);
      }

      const normalized: ModelsCatalogPluginOverlay = {
        filters: [...overlay.filters],
        formatters: [...overlay.formatters],
      };
      const previous = overlays.get(pluginId);
      if (
        previous !== undefined
        && sameFilterEntries(previous.filters, normalized.filters)
        && sameFormatterEntries(previous.formatters, normalized.formatters)
      ) {
        return false;
      }

      if (previous !== undefined) {
        for (const entry of previous.filters) filterOwnerById.delete(entry.id);
        for (const entry of previous.formatters) formatterOwnerById.delete(entry.id);
      }
      overlays.set(pluginId, normalized);
      for (const entry of normalized.filters) filterOwnerById.set(entry.id, pluginId);
      for (const entry of normalized.formatters) formatterOwnerById.set(entry.id, pluginId);
      rebuildSorted();
      return true;
    },
    clearPluginOverlay,
    getFilterPluginOwner: id => filterOwnerById.get(id) ?? null,
    getFormatterPluginOwner: id => formatterOwnerById.get(id) ?? null,
  };

  return {
    registry,
    resetForTesting() {
      overlays.clear();
      filterOwnerById.clear();
      formatterOwnerById.clear();
      sortedFilters = [];
      sortedFormatters = [];
    },
  };
};

const { registry, resetForTesting } = createModelsCatalogRegistry();

export const modelsCatalogRegistry: ModelsCatalogRegistry = registry;
export const resetModelsCatalogRegistryForTesting = resetForTesting;

export const buildModelsCatalogRequestContext = (c: AuthedContext): ModelsCatalogRequestContext => ({
  user: userFromContext(c),
  apiKey: apiKeyFromContext(c),
  headers: new Headers(c.req.raw.headers),
  url: new URL(c.req.url),
});

export const toPublicModelsResponse = (models: readonly PublicModel[]): PublicModelsResponse => {
  const data = [...models];
  return {
    object: 'list',
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
    data,
  };
};

export const applyModelsCatalogFilters = async (
  models: readonly PublicModel[],
  ctx: ModelsCatalogRequestContext,
): Promise<PublicModel[]> => {
  const filters = modelsCatalogRegistry.listFilters();
  if (filters.length === 0) return [...models];
  let current: readonly PublicModel[] = models;
  for (const entry of filters) {
    const next = await entry.filter(current, ctx);
    if (!Array.isArray(next)) {
      throw new Error(`Models catalog filter "${entry.id}" must return an array of models`);
    }
    current = next;
  }
  return [...current];
};

export const findMatchingModelsCatalogFormatter = (
  ctx: ModelsCatalogRequestContext,
): ModelsCatalogFormatterEntry | undefined => {
  for (const entry of modelsCatalogRegistry.listFormatters()) {
    if (entry.formatter.match(ctx)) return entry;
  }
  return undefined;
};

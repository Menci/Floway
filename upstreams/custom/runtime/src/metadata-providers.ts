import {
  isValidCustomModelMetadataProviderId,
  type CustomModelMetadataContext,
  type CustomModelMetadataProvider,
} from '@floway-dev/upstream-custom-shared';

export type { CustomModelMetadataContext, CustomModelMetadataProvider };

export interface CustomModelMetadataStorageBindings<TKv = unknown, TFiles = unknown> {
  readonly kv: TKv;
  readonly files: TFiles;
}

export interface RegisteredCustomModelMetadataProvider {
  readonly pluginId: string;
  readonly provider: CustomModelMetadataProvider;
  readonly storage: CustomModelMetadataStorageBindings;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const validateCustomModelMetadataProvider = <TKv = unknown, TFiles = unknown>(
  value: unknown,
): CustomModelMetadataProvider<TKv, TFiles> => {
  if (!isRecord(value)) {
    throw new Error('Custom model metadata provider must be an object.');
  }
  if (!isValidCustomModelMetadataProviderId(value.id)) {
    throw new Error('Custom model metadata provider id must be "<pluginId>:<slug>".');
  }
  if (typeof value.displayName !== 'string' || value.displayName.trim().length === 0) {
    throw new Error(`Custom model metadata provider "${value.id}" displayName must be a non-empty string.`);
  }
  const hasParseRaw = value.parseRawModel !== undefined;
  const hasEnrich = value.enrichModels !== undefined;
  if (hasParseRaw && typeof value.parseRawModel !== 'function') {
    throw new Error(`Custom model metadata provider "${value.id}" parseRawModel must be a function when provided.`);
  }
  if (hasEnrich && typeof value.enrichModels !== 'function') {
    throw new Error(`Custom model metadata provider "${value.id}" enrichModels must be a function when provided.`);
  }
  if (!hasParseRaw && !hasEnrich) {
    throw new Error(
      `Custom model metadata provider "${value.id}" must define at least one of parseRawModel or enrichModels.`,
    );
  }
  return value as unknown as CustomModelMetadataProvider<TKv, TFiles>;
};

const sameOverlay = (
  previous: ReadonlyMap<string, RegisteredCustomModelMetadataProvider> | undefined,
  next: ReadonlyMap<string, RegisteredCustomModelMetadataProvider>,
): boolean => {
  if (previous === undefined || previous.size !== next.size) return false;
  for (const [id, entry] of next) {
    const prev = previous.get(id);
    if (
      prev === undefined
      || prev.pluginId !== entry.pluginId
      || prev.provider !== entry.provider
      || prev.storage.kv !== entry.storage.kv
      || prev.storage.files !== entry.storage.files
    ) {
      return false;
    }
  }
  return true;
};

const overlaysByPlugin = new Map<string, Map<string, RegisteredCustomModelMetadataProvider>>();
const byId = new Map<string, RegisteredCustomModelMetadataProvider>();

const clearPluginOverlay = (pluginId: string): boolean => {
  const previous = overlaysByPlugin.get(pluginId);
  if (previous === undefined) return false;
  overlaysByPlugin.delete(pluginId);
  for (const id of previous.keys()) byId.delete(id);
  return true;
};

export const customModelMetadataRegistry = {
  find: (id: string): RegisteredCustomModelMetadataProvider | undefined => byId.get(id),
  list: (): readonly RegisteredCustomModelMetadataProvider[] => [...byId.values()],
  getPluginOwner: (id: string): string | null => byId.get(id)?.pluginId ?? null,
  setPluginOverlay: <TKv, TFiles>(
    pluginId: string,
    providers: readonly CustomModelMetadataProvider<TKv, TFiles>[],
    storage: CustomModelMetadataStorageBindings<TKv, TFiles>,
  ): boolean => {
    const staged = new Map<string, RegisteredCustomModelMetadataProvider>();
    for (const provider of providers) {
      if (staged.has(provider.id)) {
        throw new Error(`Plugin "${pluginId}" registers duplicate custom model metadata provider "${provider.id}".`);
      }
      const existing = byId.get(provider.id);
      if (existing !== undefined && existing.pluginId !== pluginId) {
        throw new Error(
          `Custom model metadata provider "${provider.id}" conflicts with plugin "${existing.pluginId}".`,
        );
      }
      staged.set(provider.id, {
        pluginId,
        provider: provider as CustomModelMetadataProvider,
        storage,
      });
    }

    if (staged.size === 0) return clearPluginOverlay(pluginId);
    const previous = overlaysByPlugin.get(pluginId);
    if (sameOverlay(previous, staged)) return false;

    if (previous !== undefined) {
      for (const id of previous.keys()) byId.delete(id);
    }
    overlaysByPlugin.set(pluginId, staged);
    for (const [id, entry] of staged) byId.set(id, entry);
    return true;
  },
  clearPluginOverlay,
  resetForTesting: (): void => {
    overlaysByPlugin.clear();
    byId.clear();
  },
};

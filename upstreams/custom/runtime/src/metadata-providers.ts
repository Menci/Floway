import type { UpstreamModelConfig } from '@floway-dev/upstream';
import { isValidCustomMetadataProviderId, type CustomAuthStyle } from '@floway-dev/upstream-custom-shared';

export interface CustomModelMetadataStorageTtlOptions {
  readonly ttlMs?: number;
}

export interface CustomModelMetadataStorageListOptions {
  readonly prefix?: string;
  readonly limit?: number;
}

export interface CustomModelMetadataKvEntry<T = unknown> {
  readonly key: string;
  readonly value: T;
  readonly version: number;
  readonly expiresAt: number | null;
  readonly updatedAt: number;
}

export type CustomModelMetadataKvConditionalWriteResult =
  | { readonly ok: true; readonly version: number }
  | { readonly ok: false };

// Structurally identical to `PluginKvStore` in `@floway-dev/gateway-plugins-shared`
// so `upstreams/custom/runtime` stays independent of `gateway/*`.
export interface CustomModelMetadataKvStore {
  get<T = unknown>(key: string): Promise<CustomModelMetadataKvEntry<T> | null>;
  set(key: string, value: unknown, options?: CustomModelMetadataStorageTtlOptions): Promise<number>;
  setIfAbsent(
    key: string,
    value: unknown,
    options?: CustomModelMetadataStorageTtlOptions,
  ): Promise<CustomModelMetadataKvConditionalWriteResult>;
  compareAndSet(
    key: string,
    expectedVersion: number,
    value: unknown,
    options?: CustomModelMetadataStorageTtlOptions,
  ): Promise<CustomModelMetadataKvConditionalWriteResult>;
  increment(key: string, delta?: number, options?: CustomModelMetadataStorageTtlOptions): Promise<number>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: CustomModelMetadataStorageListOptions): Promise<CustomModelMetadataKvEntry<T>[]>;
}

export interface CustomModelMetadataFilePutOptions extends CustomModelMetadataStorageTtlOptions {
  readonly contentType?: string;
}

export interface CustomModelMetadataFileMetadata {
  readonly key: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly expiresAt: number | null;
  readonly updatedAt: number;
}

export interface CustomModelMetadataFileEntry extends CustomModelMetadataFileMetadata {
  readonly data: Uint8Array;
}

// Structurally identical to `PluginFileStore` in `@floway-dev/gateway-plugins-shared`
// so `upstreams/custom/runtime` stays independent of `gateway/*`.
export interface CustomModelMetadataFileStore {
  get(key: string): Promise<CustomModelMetadataFileEntry | null>;
  head(key: string): Promise<CustomModelMetadataFileMetadata | null>;
  put(
    key: string,
    data: Uint8Array | string,
    options?: CustomModelMetadataFilePutOptions,
  ): Promise<CustomModelMetadataFileMetadata>;
  delete(key: string): Promise<boolean>;
  list(options?: CustomModelMetadataStorageListOptions): Promise<CustomModelMetadataFileMetadata[]>;
}

export interface CustomModelMetadataContext<
  TKv = CustomModelMetadataKvStore,
  TFiles = CustomModelMetadataFileStore,
> {
  readonly upstreamId: string;
  readonly baseUrl: string;
  readonly authStyle: CustomAuthStyle;
  readonly kv: TKv;
  readonly files: TFiles;
  readonly signal?: AbortSignal;
}

export interface CustomModelMetadataProvider<
  TKv = CustomModelMetadataKvStore,
  TFiles = CustomModelMetadataFileStore,
> {
  readonly id: string;
  readonly displayName: string;
  readonly parseRawModel?: (
    rawItem: unknown,
    parsed: UpstreamModelConfig,
    ctx: CustomModelMetadataContext<TKv, TFiles>,
  ) => UpstreamModelConfig | void | Promise<UpstreamModelConfig | void>;
  readonly enrichModels?: (
    models: readonly UpstreamModelConfig[],
    ctx: CustomModelMetadataContext<TKv, TFiles>,
  ) => readonly UpstreamModelConfig[] | Promise<readonly UpstreamModelConfig[]>;
}

export interface CustomModelMetadataStorageBindings<
  TKv = CustomModelMetadataKvStore,
  TFiles = CustomModelMetadataFileStore,
> {
  readonly kv: TKv;
  readonly files: TFiles;
}

export interface RegisteredCustomModelMetadataProvider<
  TKv = CustomModelMetadataKvStore,
  TFiles = CustomModelMetadataFileStore,
> {
  readonly pluginId: string;
  readonly provider: CustomModelMetadataProvider<TKv, TFiles>;
  readonly storage: CustomModelMetadataStorageBindings<TKv, TFiles>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const validateCustomModelMetadataProvider = (value: unknown): CustomModelMetadataProvider => {
  if (!isRecord(value)) {
    throw new Error('Custom model metadata provider must be an object.');
  }
  if (!isValidCustomMetadataProviderId(value.id)) {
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
      `Custom model metadata provider "${value.id}" must implement at least one of parseRawModel or enrichModels.`,
    );
  }
  return value as unknown as CustomModelMetadataProvider;
};

const sameOverlay = (
  previous: Map<string, RegisteredCustomModelMetadataProvider> | undefined,
  next: Map<string, RegisteredCustomModelMetadataProvider>,
): boolean => {
  if (previous === undefined || previous.size !== next.size) return false;
  const prevEntries = previous.entries();
  for (const [id, entry] of next) {
    const prev = prevEntries.next();
    if (
      prev.done
      || prev.value[0] !== id
      || prev.value[1].provider !== entry.provider
      || prev.value[1].storage.kv !== entry.storage.kv
      || prev.value[1].storage.files !== entry.storage.files
    ) {
      return false;
    }
  }
  return true;
};

export interface CustomModelMetadataRegistry {
  find(id: string): RegisteredCustomModelMetadataProvider | undefined;
  has(id: string): boolean;
  getPluginOwner(id: string): string | null;
  list(): readonly RegisteredCustomModelMetadataProvider[];
  setPluginOverlay(
    pluginId: string,
    providers: readonly CustomModelMetadataProvider[],
    storage: CustomModelMetadataStorageBindings,
  ): boolean;
  clearPluginOverlay(pluginId: string): boolean;
  resetForTesting(): void;
}

const createCustomModelMetadataRegistry = (): CustomModelMetadataRegistry => {
  const overlaysByPlugin = new Map<string, Map<string, RegisteredCustomModelMetadataProvider>>();
  const byId = new Map<string, RegisteredCustomModelMetadataProvider>();

  const clearPluginOverlay = (pluginId: string): boolean => {
    const previous = overlaysByPlugin.get(pluginId);
    if (previous === undefined) return false;
    for (const id of previous.keys()) {
      byId.delete(id);
    }
    overlaysByPlugin.delete(pluginId);
    return true;
  };

  return {
    find(id) {
      return byId.get(id);
    },
    has(id) {
      return byId.has(id);
    },
    getPluginOwner(id) {
      return byId.get(id)?.pluginId ?? null;
    },
    list() {
      return [...byId.values()];
    },
    setPluginOverlay(pluginId, providers, storage) {
      const staged = new Map<string, RegisteredCustomModelMetadataProvider>();
      for (const rawProvider of providers) {
        const provider = validateCustomModelMetadataProvider(rawProvider);
        if (staged.has(provider.id)) {
          throw new Error(`Plugin "${pluginId}" registers duplicate custom model metadata provider "${provider.id}".`);
        }
        const existing = byId.get(provider.id);
        if (existing !== undefined && existing.pluginId !== pluginId) {
          throw new Error(
            `Custom model metadata provider "${provider.id}" from plugin "${pluginId}" conflicts with plugin "${existing.pluginId}".`,
          );
        }
        staged.set(provider.id, { pluginId, provider, storage });
      }
      if (staged.size === 0) return clearPluginOverlay(pluginId);
      const previous = overlaysByPlugin.get(pluginId);
      if (sameOverlay(previous, staged)) return false;
      if (previous !== undefined) {
        for (const id of previous.keys()) {
          byId.delete(id);
        }
      }
      overlaysByPlugin.set(pluginId, staged);
      for (const [id, entry] of staged) {
        byId.set(id, entry);
      }
      return true;
    },
    clearPluginOverlay,
    resetForTesting() {
      overlaysByPlugin.clear();
      byId.clear();
    },
  };
};

export const customModelMetadataRegistry: CustomModelMetadataRegistry = createCustomModelMetadataRegistry();

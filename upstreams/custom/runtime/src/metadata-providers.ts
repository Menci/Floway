import {
  getUpstreamContributionRegistry,
  type RegisteredUpstreamContribution,
} from '@floway-dev/upstream';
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

interface CustomModelMetadataEntryValue {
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

const sameEntryValue = (
  previous: CustomModelMetadataEntryValue,
  next: CustomModelMetadataEntryValue,
): boolean =>
  previous.provider === next.provider
  && previous.storage.kv === next.storage.kv
  && previous.storage.files === next.storage.files;

const backingRegistry = getUpstreamContributionRegistry<CustomModelMetadataEntryValue>(
  'customModelMetadata',
);

const toRegisteredProvider = (
  entry: RegisteredUpstreamContribution<CustomModelMetadataEntryValue>,
): RegisteredCustomModelMetadataProvider => ({
  pluginId: entry.pluginId,
  provider: entry.value.provider,
  storage: entry.value.storage,
});

export const customModelMetadataRegistry = {
  find: (id: string): RegisteredCustomModelMetadataProvider | undefined => {
    const entry = backingRegistry.find(id);
    return entry === undefined ? undefined : toRegisteredProvider(entry);
  },
  setPluginOverlay: <TKv, TFiles>(
    pluginId: string,
    providers: readonly CustomModelMetadataProvider<TKv, TFiles>[],
    storage: CustomModelMetadataStorageBindings<TKv, TFiles>,
  ): boolean =>
    backingRegistry.setPluginOverlay(
      pluginId,
      providers.map(provider => ({
        id: provider.id,
        value: {
          provider: provider as CustomModelMetadataProvider,
          storage,
        },
      })),
      sameEntryValue,
    ),
  clearPluginOverlay: (pluginId: string): boolean => backingRegistry.clearPluginOverlay(pluginId),
  resetForTesting: (): void => backingRegistry.resetForTesting(),
};

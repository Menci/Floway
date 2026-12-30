import type { PluginFileStore, PluginKvStore } from '@floway-dev/plugin-contracts';
import {
  getUpstreamContributionRegistry,
  type RegisteredUpstreamContribution,
} from '@floway-dev/upstream';
import {
  isValidCustomModelMetadataProviderId,
  type CustomModelMetadataEnricher,
} from '@floway-dev/upstream-custom-shared';

export interface CustomModelMetadataStorageBindings {
  readonly kv: PluginKvStore;
  readonly files: PluginFileStore;
}

export interface CustomModelMetadataRegistration {
  readonly id: string;
  readonly enricher: CustomModelMetadataEnricher;
}

export interface RegisteredCustomModelMetadataProvider {
  readonly id: string;
  readonly pluginId: string;
  readonly enricher: CustomModelMetadataEnricher;
  readonly storage: CustomModelMetadataStorageBindings;
}

interface CustomModelMetadataEntryValue {
  readonly enricher: CustomModelMetadataEnricher;
  readonly storage: CustomModelMetadataStorageBindings;
}

export const validateCustomModelMetadataRegistration = (
  id: unknown,
  enricher: unknown,
): CustomModelMetadataRegistration => {
  if (!isValidCustomModelMetadataProviderId(id)) {
    throw new Error('Custom model metadata provider id must be "<pluginId>:<slug>".');
  }
  if (typeof enricher !== 'function') {
    throw new Error(`Custom model metadata provider "${id}" enricher must be a function.`);
  }
  return {
    id,
    enricher: enricher as CustomModelMetadataEnricher,
  };
};

const sameEntryValue = (
  previous: CustomModelMetadataEntryValue,
  next: CustomModelMetadataEntryValue,
): boolean =>
  previous.enricher === next.enricher
  && previous.storage.kv === next.storage.kv
  && previous.storage.files === next.storage.files;

const backingRegistry = getUpstreamContributionRegistry<CustomModelMetadataEntryValue>(
  'customModelMetadata',
);

const toRegisteredProvider = (
  entry: RegisteredUpstreamContribution<CustomModelMetadataEntryValue>,
): RegisteredCustomModelMetadataProvider => ({
  id: entry.id,
  pluginId: entry.pluginId,
  enricher: entry.value.enricher,
  storage: entry.value.storage,
});

export const customModelMetadataRegistry = {
  find: (id: string): RegisteredCustomModelMetadataProvider | undefined => {
    const entry = backingRegistry.find(id);
    return entry === undefined ? undefined : toRegisteredProvider(entry);
  },
  setPluginOverlay: (
    pluginId: string,
    registrations: readonly CustomModelMetadataRegistration[],
    storage: CustomModelMetadataStorageBindings,
  ): boolean =>
    backingRegistry.setPluginOverlay(
      pluginId,
      registrations.map(({ id, enricher }) => ({
        id,
        value: { enricher, storage },
      })),
      sameEntryValue,
    ),
  clearPluginOverlay: (pluginId: string): boolean => backingRegistry.clearPluginOverlay(pluginId),
  resetForTesting: (): void => backingRegistry.resetForTesting(),
};

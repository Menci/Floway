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

export interface RegisteredCustomModelMetadataProvider {
  readonly pluginId: string;
  readonly enricher: CustomModelMetadataEnricher;
  readonly storage: CustomModelMetadataStorageBindings;
}

interface CustomModelMetadataEntryValue {
  readonly enricher: CustomModelMetadataEnricher;
  readonly storage: CustomModelMetadataStorageBindings;
}

export const validateCustomModelMetadataEnricher = (
  pluginId: string,
  enricher: unknown,
): CustomModelMetadataEnricher => {
  if (!isValidCustomModelMetadataProviderId(pluginId)) {
    throw new Error(`Custom model metadata plugin id "${pluginId}" is invalid.`);
  }
  if (typeof enricher !== 'function') {
    throw new Error(`Custom model metadata enricher for plugin "${pluginId}" must be a function.`);
  }
  return enricher as CustomModelMetadataEnricher;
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
  pluginId: entry.pluginId,
  enricher: entry.value.enricher,
  storage: entry.value.storage,
});

export const customModelMetadataRegistry = {
  find: (pluginId: string): RegisteredCustomModelMetadataProvider | undefined => {
    const entry = backingRegistry.find(pluginId);
    return entry === undefined ? undefined : toRegisteredProvider(entry);
  },
  setPluginEnricher: (
    pluginId: string,
    enricher: CustomModelMetadataEnricher | null,
    storage: CustomModelMetadataStorageBindings,
  ): boolean =>
    backingRegistry.setPluginOverlay(
      pluginId,
      enricher === null ? [] : [{ id: pluginId, value: { enricher, storage } }],
      sameEntryValue,
    ),
  clearPluginEnricher: (pluginId: string): boolean => backingRegistry.clearPluginOverlay(pluginId),
  resetForTesting: (): void => backingRegistry.resetForTesting(),
};

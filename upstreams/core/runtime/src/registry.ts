import type { UpstreamPipelineMap } from './pipeline/space.ts';
import type { UpstreamRuntimeRepo } from './repo.ts';
import type { UpstreamScheduledOptions } from './scheduled.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  createLayeredUpstreamStore,
  type UpstreamCatalogMode,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOptionDefaults,
  type UpstreamRecord,
} from '@floway-dev/upstream-shared';

export interface UpstreamGetModelsOptions {
  readonly fetcher: Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly manualModels?: readonly UpstreamModelConfig[];
}

// Complete upstream registration for one `UpstreamKind`: static pipeline map
// for data-plane dispatch plus management hooks (`defaultOptions`, `catalogMode`,
// `getModels`, optional `runScheduledTask`).
export interface UpstreamRegistration {
  readonly kind: UpstreamKind;
  readonly defaultOptions: UpstreamOptionDefaults;
  readonly catalogMode: UpstreamCatalogMode;
  readonly requiresNetworkForModels?: (record: Pick<UpstreamRecord, 'kind' | 'config'>) => boolean;
  readonly sameRemoteConnection?: (previous: UpstreamRecord, next: UpstreamRecord) => boolean;
  readonly pipelines: UpstreamPipelineMap;
  readonly getModels: (record: UpstreamRecord, options: UpstreamGetModelsOptions) => Promise<readonly UpstreamModel[]>;
  readonly projectManualModels?: (record: UpstreamRecord, manualModels: readonly UpstreamModelConfig[]) => readonly UpstreamModel[];
  readonly runScheduledTask?: (record: UpstreamRecord, options: UpstreamScheduledOptions) => Promise<void>;
}

export interface UpstreamRegistry {
  register(registration: UpstreamRegistration): void;
  find(kind: UpstreamKind): UpstreamRegistration | undefined;
  get(kind: UpstreamKind): UpstreamRegistration;
  has(kind: string): boolean;
  isBuiltin(kind: string): boolean;
  list(): readonly UpstreamRegistration[];
  kinds(): readonly UpstreamKind[];
  setPluginOverlay(pluginId: string, registrations: readonly UpstreamRegistration[]): boolean;
  clearPluginOverlay(pluginId: string): boolean;
  clearPluginOverlaysForTesting(): boolean;
  getPluginOwner(kind: string): string | null;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
  replaceAllForTesting(next: readonly UpstreamRegistration[]): readonly UpstreamRegistration[];
}

const store = createLayeredUpstreamStore<UpstreamRegistration>({
  entryLabel: 'Upstream kind',
  storeLabel: 'upstreamRegistry',
});

export const upstreamRegistry: UpstreamRegistry = {
  register(registration) {
    store.registerBuiltin(registration);
  },
  find(kind) {
    return store.get(kind);
  },
  get(kind) {
    return store.require(kind);
  },
  has(kind) {
    return store.has(kind);
  },
  isBuiltin(kind) {
    return store.isBuiltin(kind);
  },
  list() {
    return store.list();
  },
  kinds() {
    return store.kinds();
  },
  setPluginOverlay(pluginId, registrations) {
    return store.setPluginOverlay(pluginId, registrations);
  },
  clearPluginOverlay(pluginId) {
    return store.clearPluginOverlay(pluginId);
  },
  clearPluginOverlaysForTesting() {
    return store.clearOverlays();
  },
  getPluginOwner(kind) {
    return store.getPluginOwner(kind);
  },
  subscribe(listener) {
    return store.subscribe(listener);
  },
  getVersion() {
    return store.getVersion();
  },
  replaceAllForTesting(next) {
    return store.replaceAllBuiltinsForTesting(next);
  },
};

export const upstreamRequiresNetworkForModels = (
  record: Pick<UpstreamRecord, 'kind' | 'config'>,
): boolean => {
  const registration = upstreamRegistry.get(record.kind);
  return registration.requiresNetworkForModels
    ? registration.requiresNetworkForModels(record)
    : registration.catalogMode !== 'local-manual';
};

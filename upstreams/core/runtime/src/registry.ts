import type { UpstreamPipelineMap } from './pipeline/space.ts';
import type { UpstreamRuntimeRepo } from './repo.ts';
import type { UpstreamScheduledOptions } from './scheduled.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  createLayeredUpstreamRegistry,
  type LayeredUpstreamRegistry,
  type UpstreamCatalogMode,
  type UpstreamKind,
  type UpstreamMetricDisplay,
  type UpstreamMetricDisplayOptions,
  type UpstreamMetricIdentity,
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
  readonly optionDefaultsForRecord?: (record: Pick<UpstreamRecord, 'config'>) => UpstreamOptionDefaults;
  readonly catalogMode: UpstreamCatalogMode;
  readonly requiresNetworkForModels?: (record: Pick<UpstreamRecord, 'kind' | 'config'>) => boolean;
  readonly sameRemoteConnection?: (previous: UpstreamRecord, next: UpstreamRecord) => boolean;
  readonly resolveUpstreamMetricDisplay?: (identity: UpstreamMetricIdentity, options: UpstreamMetricDisplayOptions) => UpstreamMetricDisplay | null;
  readonly readUpstreamMetricResetAt?: (record: UpstreamRecord, identity: UpstreamMetricIdentity) => string | null;
  readonly pipelines: UpstreamPipelineMap;
  readonly getModels: (record: UpstreamRecord, options: UpstreamGetModelsOptions) => Promise<readonly UpstreamModel[]>;
  readonly projectManualModels?: (record: UpstreamRecord, manualModels: readonly UpstreamModelConfig[]) => readonly UpstreamModel[];
  readonly runScheduledTask?: (record: UpstreamRecord, options: UpstreamScheduledOptions) => Promise<void>;
}

export interface UpstreamRegistry extends LayeredUpstreamRegistry<UpstreamRegistration> {
  register(registration: UpstreamRegistration): void;
  getVersion(): number;
  replaceAllForTesting(registrations: readonly UpstreamRegistration[]): readonly UpstreamRegistration[];
}

const {
  registry,
  registerBuiltin,
  getVersion,
  replaceAllBuiltinsForTesting,
} = createLayeredUpstreamRegistry<UpstreamRegistration>({
  entryLabel: 'Upstream',
  registryLabel: 'upstreamRegistry',
});

export const upstreamRegistry: UpstreamRegistry = {
  ...registry,
  register: registerBuiltin,
  getVersion,
  replaceAllForTesting: replaceAllBuiltinsForTesting,
};

export const upstreamRequiresNetworkForModels = (
  record: Pick<UpstreamRecord, 'kind' | 'config'>,
): boolean => {
  const registration = upstreamRegistry.get(record.kind);
  return registration.requiresNetworkForModels
    ? registration.requiresNetworkForModels(record)
    : registration.catalogMode !== 'local-manual';
};

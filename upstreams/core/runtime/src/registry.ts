import type { UpstreamPipelineMap } from './pipeline/space.ts';
import type { UpstreamRuntimeRepo } from './repo.ts';
import type { UpstreamScheduledOptions } from './scheduled.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  assertUpstreamKind,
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
  get(kind: UpstreamKind): UpstreamRegistration;
  list(): readonly UpstreamRegistration[];
  replaceAllForTesting(next: readonly UpstreamRegistration[]): readonly UpstreamRegistration[];
}

const registrations = new Map<UpstreamKind, UpstreamRegistration>();

const insertRegistration = (
  target: Map<UpstreamKind, UpstreamRegistration>,
  registration: UpstreamRegistration,
): void => {
  assertUpstreamKind(registration.kind);
  const existing = target.get(registration.kind);
  if (existing === registration) return;
  if (existing !== undefined) {
    throw new Error(`Upstream kind "${registration.kind}" is already registered in upstreamRegistry`);
  }
  target.set(registration.kind, registration);
};

export const upstreamRegistry: UpstreamRegistry = {
  register(registration) {
    insertRegistration(registrations, registration);
  },
  get(kind) {
    const registration = registrations.get(kind);
    if (registration === undefined) {
      throw new Error(`Upstream kind "${kind}" is not registered in upstreamRegistry`);
    }
    return registration;
  },
  list() {
    return [...registrations.values()];
  },
  replaceAllForTesting(next) {
    const staged = new Map<UpstreamKind, UpstreamRegistration>();
    for (const registration of next) {
      insertRegistration(staged, registration);
    }
    const previous = [...registrations.values()];
    registrations.clear();
    for (const [kind, registration] of staged) {
      registrations.set(kind, registration);
    }
    return previous;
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

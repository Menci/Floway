import type { CodexModelMetadata } from './codex.ts';
import type { UpstreamPipelineMap } from './pipeline/space.ts';
import type { UpstreamRuntimeRepo } from './repo.ts';
import type { UpstreamScheduledOptions } from './scheduled.ts';
import type { Fetcher } from '@floway-dev/http';
import type { UpstreamKind, UpstreamModel, UpstreamModelConfig, UpstreamOptionDefaults, UpstreamRecord, UpstreamSnapshot } from '@floway-dev/upstream-shared';

export interface OpenAIResponsesSessionPolicy {
  readonly resolveRetentionSeconds: (upstream: UpstreamSnapshot, model: UpstreamModel) => number;
  readonly resolveScopeKey: (upstream: UpstreamSnapshot) => string;
}

export interface UpstreamGetModelsOptions {
  readonly fetcher: Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly manualModels?: readonly UpstreamModelConfig[];
}

// Describes how an upstream produces its model catalog:
// - `'remote'`: models are discovered exclusively from the upstream API.
// - `'local-manual'`: models come solely from operator-defined manual models.
// - `'hybrid'`: operator manual models overlay remote discovery.
export type UpstreamCatalogMode = 'remote' | 'local-manual' | 'hybrid';

// Complete upstream registration for one `UpstreamKind`: static pipeline map
// for data-plane dispatch plus management hooks (`defaultOptions`, `catalogMode`,
// `getModels`, optional `runScheduledTask` / `codexModelMetadata`).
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
  readonly codexModelMetadata?: (model: UpstreamModel) => CodexModelMetadata | undefined;
  readonly openaiResponsesSessionPolicy?: OpenAIResponsesSessionPolicy;
}

export interface UpstreamRegistry {
  register(registration: UpstreamRegistration): void;
  get(kind: UpstreamKind): UpstreamRegistration;
  list(): readonly UpstreamRegistration[];
  replaceAllForTesting(next: readonly UpstreamRegistration[]): readonly UpstreamRegistration[];
}

const registrations = new Map<UpstreamKind, UpstreamRegistration>();

export const upstreamRegistry: UpstreamRegistry = {
  register(registration) {
    const existing = registrations.get(registration.kind);
    if (existing === registration) return;
    if (existing !== undefined) {
      throw new Error(`Upstream kind "${registration.kind}" is already registered in upstreamRegistry`);
    }
    registrations.set(registration.kind, registration);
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
    const previous = [...registrations.values()];
    registrations.clear();
    for (const registration of next) {
      upstreamRegistry.register(registration);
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

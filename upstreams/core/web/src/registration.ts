import type { ComponentType } from 'react';
import type { RefinementCtx } from 'zod';

import type {
  ChatEndpointKey,
  CopyableUpstreamBase,
  ModelValidationIssue,
  UpstreamConfigSectionProps,
  UpstreamEditorValues,
  UpstreamSignal,
  UpstreamSignalBuildContext,
  UpstreamTranslator,
  UpstreamWebRecordBase,
} from './types';
import {
  assertUpstreamKind,
  createLayeredUpstreamStore,
  type ModelKind,
  type UpstreamCatalogMode,
  type UpstreamKind,
  type UpstreamMetricDisplayOptions,
  type UpstreamMetricDisplaySeries,
  type UpstreamMetricSample,
  type UpstreamModelConfig,
} from '@floway-dev/upstream-shared';

export type UpstreamKindIconSpec =
  | { readonly kind: 'svg'; readonly url: string; readonly maskSize: string }
  | { readonly kind: 'component'; readonly Component: ComponentType<{ className?: string }> };

export interface UpstreamUsageRefreshRequirement {
  readonly disabled: boolean;
  readonly hintKey?: string;
}

export interface UpstreamIdFieldSpec {
  readonly visible?: boolean;
  readonly labelKey?: string;
  readonly placeholderKey?: string;
}

export interface UpstreamWebRegistration<
  Kind extends UpstreamKind = UpstreamKind,
  TRecord extends UpstreamWebRecordBase & { kind: Kind } = UpstreamWebRecordBase & { kind: Kind },
  TConfig = TRecord['config'],
  TState = TRecord['state'],
> {
  readonly kind: Kind;
  readonly catalogMode: UpstreamCatalogMode;
  readonly defaultName: string;
  readonly defaultNameKey?: string;
  readonly displayName: string;
  readonly icon: UpstreamKindIconSpec;
  readonly isOAuth?: boolean;
  readonly supportsUsageRefresh?: boolean;
  readonly supportsExternalWebSearch?: boolean;
  readonly upstreamIdField?: UpstreamIdFieldSpec;
  readonly chatEndpointKeys?: readonly ChatEndpointKey[];
  readonly supportedModelKinds?: readonly ModelKind[];
  readonly supportsDecisionTarget?: boolean;
  readonly formatSummary: (record: TRecord, t: UpstreamTranslator) => string;
  readonly formatPlanLabel?: (record: TRecord) => string | null;
  readonly buildSignals?: (record: TRecord, ctx: UpstreamSignalBuildContext) => UpstreamSignal[];
  readonly canFetchModelCatalog?: (config: TConfig) => boolean;
  readonly autoFetchEnabled?: (config: TConfig) => boolean;
  readonly manualOverridesShadowAuto?: (config: TConfig) => boolean;
  readonly usageRefreshRequirement?: (config: TConfig, state: TState) => UpstreamUsageRefreshRequirement;
  readonly cloneForCopy: (source: TRecord, base: CopyableUpstreamBase) => TRecord;
  readonly prepareFormConfig: (record: TRecord) => TConfig;
  readonly normalizeSubmitConfig?: (config: TConfig) => TConfig;
  readonly validateForm?: (
    values: UpstreamEditorValues<TConfig, TState>,
    mode: 'create' | 'edit',
    ctx: RefinementCtx,
  ) => void;
  readonly validateManualModel?: (model: UpstreamModelConfig, hasUpstreamModelId: boolean) => ModelValidationIssue[];
  readonly validateModelsYaml?: (
    models: readonly UpstreamModelConfig[],
    t: UpstreamTranslator,
  ) => string | null;
  readonly resolveMetricDisplays?: (
    samples: readonly UpstreamMetricSample[],
    options: UpstreamMetricDisplayOptions,
  ) => UpstreamMetricDisplaySeries[];
  readonly metricLabelKeys?: readonly string[];
  readonly ConfigSection: ComponentType<UpstreamConfigSectionProps<TRecord>>;
  readonly ApiPathsSection?: ComponentType<{ readonly readOnly: boolean }>;
}

export type AnyUpstreamWebRegistration = UpstreamWebRegistration<any, any, any, any>;

export const defineUpstreamWebRegistration = <
  TRecord extends UpstreamWebRecordBase & { kind: UpstreamKind },
>() => <
  const Registration extends UpstreamWebRegistration<TRecord['kind'], TRecord, TRecord['config'], TRecord['state']>,
>(
  registration: Registration,
): Registration => registration;

export interface UpstreamWebRegistry {
  register(registration: AnyUpstreamWebRegistration): void;
  find(kind: UpstreamKind): AnyUpstreamWebRegistration | undefined;
  get(kind: UpstreamKind): AnyUpstreamWebRegistration;
  has(kind: string): boolean;
  isBuiltin(kind: string): boolean;
  isDegraded(kind: string): boolean;
  list(): readonly AnyUpstreamWebRegistration[];
  kinds(): readonly UpstreamKind[];
  setPluginOverlay(pluginId: string, registrations: readonly AnyUpstreamWebRegistration[]): boolean;
  clearPluginOverlay(pluginId: string): boolean;
  setDegradedFallback(registration: AnyUpstreamWebRegistration): boolean;
  clearDegradedFallback(kind: UpstreamKind): boolean;
  clearAllPluginStateForTesting(): boolean;
  getPluginOwner(kind: string): string | null;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}

const store = createLayeredUpstreamStore<AnyUpstreamWebRegistration>({
  entryLabel: 'Upstream web registration',
  storeLabel: 'upstreamWebRegistry',
});
const degradedFallbacks = new Map<UpstreamKind, AnyUpstreamWebRegistration>();
const listeners = new Set<() => void>();
let degradedVersion = 0;

const notifyListeners = (): void => {
  for (const listener of [...listeners]) {
    listener();
  }
};

store.subscribe(notifyListeners);

const find = (kind: UpstreamKind): AnyUpstreamWebRegistration | undefined =>
  store.get(kind) ?? degradedFallbacks.get(kind);

const listResolved = (): AnyUpstreamWebRegistration[] => {
  const resolved = [...store.list()];
  for (const [kind, fallback] of degradedFallbacks) {
    if (!store.has(kind)) resolved.push(fallback);
  }
  return resolved;
};

export const upstreamWebRegistry: UpstreamWebRegistry = {
  register(registration) {
    store.registerBuiltin(registration);
  },
  find,
  get(kind) {
    const registration = find(kind);
    if (registration !== undefined) return registration;
    throw new Error(`Upstream web registration "${kind}" is not registered`);
  },
  has(kind) {
    return store.has(kind) || degradedFallbacks.has(kind);
  },
  isBuiltin(kind) {
    return store.isBuiltin(kind);
  },
  isDegraded(kind) {
    return !store.has(kind) && degradedFallbacks.has(kind);
  },
  list() {
    return listResolved();
  },
  kinds() {
    return listResolved().map(registration => registration.kind);
  },
  setPluginOverlay(pluginId, registrations) {
    return store.setPluginOverlay(pluginId, registrations);
  },
  clearPluginOverlay(pluginId) {
    return store.clearPluginOverlay(pluginId);
  },
  setDegradedFallback(registration) {
    assertUpstreamKind(registration.kind);
    if (degradedFallbacks.get(registration.kind) === registration) return false;
    degradedFallbacks.set(registration.kind, registration);
    degradedVersion += 1;
    notifyListeners();
    return true;
  },
  clearDegradedFallback(kind) {
    if (!degradedFallbacks.delete(kind)) return false;
    degradedVersion += 1;
    notifyListeners();
    return true;
  },
  clearAllPluginStateForTesting() {
    const fallbacksCleared = degradedFallbacks.size > 0;
    if (fallbacksCleared) {
      degradedFallbacks.clear();
      degradedVersion += 1;
    }
    const overlaysCleared = store.clearOverlays();
    if (!overlaysCleared && fallbacksCleared) notifyListeners();
    return overlaysCleared || fallbacksCleared;
  },
  getPluginOwner(kind) {
    return store.getPluginOwner(kind);
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getVersion() {
    return store.getVersion() + degradedVersion;
  },
};

export const registerUpstreamWebRegistrations = (registrations: readonly AnyUpstreamWebRegistration[]): void => {
  for (const registration of registrations) upstreamWebRegistry.register(registration);
};

export const snapshotUpstreamWebRegistryForTesting = (): readonly AnyUpstreamWebRegistration[] =>
  store.snapshotBuiltinsForTesting();

export const replaceUpstreamWebRegistrationsForTesting = (
  registrations: readonly AnyUpstreamWebRegistration[],
): void => {
  const previousFallbacks = degradedFallbacks.size > 0 ? [...degradedFallbacks.entries()] : null;
  if (previousFallbacks !== null) {
    degradedFallbacks.clear();
    degradedVersion += 1;
  }
  try {
    store.replaceAllBuiltinsForTesting(registrations);
  } catch (error) {
    if (previousFallbacks !== null) {
      for (const [kind, fallback] of previousFallbacks) {
        degradedFallbacks.set(kind, fallback);
      }
      degradedVersion -= 1;
    }
    throw error;
  }
};

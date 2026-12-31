import type { ComponentType } from 'react';
import type { RefinementCtx } from 'zod';

import type {
  CopyableUpstreamBase,
  GenerationEndpointKey,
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
  createLayeredUpstreamRegistry,
  type DecisionTarget,
  type LayeredUpstreamRegistry,
  type ModelEndpoints,
  type ModelKind,
  type UpstreamCatalogMode,
  type UpstreamKind,
  type UpstreamMetricDisplayOptions,
  type UpstreamMetricDisplaySeries,
  type UpstreamMetricSample,
  type UpstreamModelConfig,
  type UpstreamOptionDefaults,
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

export type UpstreamDecisionTargetSpec =
  | { readonly mode: 'configurable' }
  | { readonly mode: 'fixed'; readonly target: DecisionTarget; readonly showPath?: boolean };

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
  readonly generationEndpointKeys?: readonly GenerationEndpointKey[];
  readonly supportedModelKinds?: readonly ModelKind[];
  readonly decisionTarget?: UpstreamDecisionTargetSpec;
  readonly formatSummary: (record: TRecord, t: UpstreamTranslator) => string;
  readonly formatPlanLabel?: (record: TRecord) => string | null;
  readonly buildSignals?: (record: TRecord, ctx: UpstreamSignalBuildContext) => UpstreamSignal[];
  readonly canFetchModelCatalog?: (config: TConfig) => boolean;
  readonly autoFetchEnabled?: (config: TConfig) => boolean;
  readonly defaultEndpointsForConfig?: (config: TConfig) => ModelEndpoints;
  readonly optionDefaultsForConfig?: (config: TConfig, defaults: UpstreamOptionDefaults) => UpstreamOptionDefaults;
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
  readonly preloadEditor?: (ctx: { readonly signal?: AbortSignal | undefined }) => Promise<void>;
  readonly ConfigSection: ComponentType<UpstreamConfigSectionProps<TRecord>>;
  readonly ApiPathsSection?: ComponentType<{ readonly readOnly: boolean }>;
}

export type AnyUpstreamWebRegistration = UpstreamWebRegistration<any, any, any, any>;

export const upstreamVendorLocaleNamespace = (kind: UpstreamKind): string =>
  `upstreamVendor:${kind}`;

export const defineUpstreamWebRegistration = <
  TRecord extends UpstreamWebRecordBase & { kind: UpstreamKind },
>() => <
  const Registration extends UpstreamWebRegistration<TRecord['kind'], TRecord, TRecord['config'], TRecord['state']>,
>(
  registration: Registration,
): Registration => registration;

export interface UpstreamWebRegistry extends LayeredUpstreamRegistry<AnyUpstreamWebRegistration> {
  register(registration: AnyUpstreamWebRegistration): void;
  isDegraded(kind: UpstreamKind): boolean;
  setDegradedFallback(registration: AnyUpstreamWebRegistration): boolean;
  clearDegradedFallback(kind: UpstreamKind): boolean;
  clearAllPluginStateForTesting(): boolean;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}

const {
  registry: store,
  registerBuiltin,
  getVersion: getStoreVersion,
  clearPluginOverlaysForTesting,
  replaceAllBuiltinsForTesting,
} = createLayeredUpstreamRegistry<AnyUpstreamWebRegistration>({
  entryLabel: 'Upstream web registration',
  registryLabel: 'upstreamWebRegistry',
});
const degradedFallbacks = new Map<UpstreamKind, AnyUpstreamWebRegistration>();
const listeners = new Set<() => void>();
let degradedVersion = 0;

const notifyListeners = (): void => {
  for (const listener of [...listeners]) {
    listener();
  }
};

const find = (kind: UpstreamKind): AnyUpstreamWebRegistration | undefined =>
  store.find(kind) ?? degradedFallbacks.get(kind);

const listResolved = (): AnyUpstreamWebRegistration[] => {
  const resolved = [...store.list()];
  for (const [kind, fallback] of degradedFallbacks) {
    if (!store.has(kind)) resolved.push(fallback);
  }
  return resolved;
};

export const upstreamWebRegistry: UpstreamWebRegistry = {
  register(registration) {
    const previousVersion = getStoreVersion();
    registerBuiltin(registration);
    if (getStoreVersion() !== previousVersion) notifyListeners();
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
    const changed = store.setPluginOverlay(pluginId, registrations);
    if (changed) notifyListeners();
    return changed;
  },
  clearPluginOverlay(pluginId) {
    const changed = store.clearPluginOverlay(pluginId);
    if (changed) notifyListeners();
    return changed;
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
    const overlaysCleared = clearPluginOverlaysForTesting();
    if (overlaysCleared || fallbacksCleared) notifyListeners();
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
    return getStoreVersion() + degradedVersion;
  },
};

export const registerUpstreamWebRegistrations = (registrations: readonly AnyUpstreamWebRegistration[]): void => {
  for (const registration of registrations) upstreamWebRegistry.register(registration);
};

export const replaceUpstreamWebRegistrationsForTesting = (
  registrations: readonly AnyUpstreamWebRegistration[],
): readonly AnyUpstreamWebRegistration[] => {
  const previous = replaceAllBuiltinsForTesting(registrations);
  degradedFallbacks.clear();
  notifyListeners();
  return previous;
};

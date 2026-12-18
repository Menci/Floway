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
  get(kind: UpstreamKind): AnyUpstreamWebRegistration;
  has(kind: string): boolean;
  isBuiltin(kind: string): boolean;
  list(): readonly AnyUpstreamWebRegistration[];
  kinds(): readonly UpstreamKind[];
  setPluginOverlay(pluginId: string, registrations: readonly AnyUpstreamWebRegistration[]): void;
  clearPluginOverlay(pluginId: string): void;
  setDegradedFallback(registration: AnyUpstreamWebRegistration): void;
  clearDegradedFallback(kind: UpstreamKind): void;
  clearAllPluginStateForTesting(): void;
  getPluginOwner(kind: string): string | null;
  subscribe(listener: () => void): () => void;
  getSnapshotVersion(): number;
}

const builtins = new Map<UpstreamKind, AnyUpstreamWebRegistration>();
const pluginOverlays = new Map<string, Map<UpstreamKind, AnyUpstreamWebRegistration>>();
const degradedFallbacks = new Map<UpstreamKind, AnyUpstreamWebRegistration>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;

const notifyListeners = (): void => {
  snapshotVersion += 1;
  for (const listener of [...listeners]) {
    listener();
  }
};

const insertRegistration = (
  target: Map<UpstreamKind, AnyUpstreamWebRegistration>,
  registration: AnyUpstreamWebRegistration,
): boolean => {
  assertUpstreamKind(registration.kind);
  const existing = target.get(registration.kind);
  if (existing === registration) return false;
  if (existing !== undefined) {
    throw new Error(`Upstream web registration "${registration.kind}" is already registered`);
  }
  target.set(registration.kind, registration);
  return true;
};

const findPluginOverlay = (
  kind: string,
): { readonly pluginId: string; readonly registration: AnyUpstreamWebRegistration } | null => {
  for (const [pluginId, overlay] of pluginOverlays) {
    const registration = overlay.get(kind);
    if (registration !== undefined) return { pluginId, registration };
  }
  return null;
};

const listResolved = (): AnyUpstreamWebRegistration[] => {
  const resolved: AnyUpstreamWebRegistration[] = [];
  const seen = new Set<UpstreamKind>();
  for (const [kind, builtin] of builtins) {
    resolved.push(findPluginOverlay(kind)?.registration ?? builtin);
    seen.add(kind);
  }
  for (const overlay of pluginOverlays.values()) {
    for (const [kind, registration] of overlay) {
      if (seen.has(kind)) continue;
      resolved.push(registration);
      seen.add(kind);
    }
  }
  for (const [kind, fallback] of degradedFallbacks) {
    if (seen.has(kind)) continue;
    resolved.push(fallback);
    seen.add(kind);
  }
  return resolved;
};

export const upstreamWebRegistry: UpstreamWebRegistry = {
  register(registration) {
    if (insertRegistration(builtins, registration)) {
      notifyListeners();
    }
  },
  get(kind) {
    const pluginMatch = findPluginOverlay(kind);
    if (pluginMatch !== null) return pluginMatch.registration;
    const builtin = builtins.get(kind);
    if (builtin !== undefined) return builtin;
    const fallback = degradedFallbacks.get(kind);
    if (fallback !== undefined) return fallback;
    throw new Error(`Upstream web registration "${kind}" is not registered`);
  },
  has(kind) {
    return findPluginOverlay(kind) !== null || builtins.has(kind) || degradedFallbacks.has(kind);
  },
  isBuiltin(kind) {
    return builtins.has(kind);
  },
  list() {
    return listResolved();
  },
  kinds() {
    return listResolved().map(registration => registration.kind);
  },
  setPluginOverlay(pluginId, registrations) {
    if (pluginId.length === 0) {
      throw new Error('Plugin id must be non-empty when setting upstreamWebRegistry overlay');
    }
    const staged = new Map<UpstreamKind, AnyUpstreamWebRegistration>();
    for (const registration of registrations) {
      assertUpstreamKind(registration.kind);
      if (staged.has(registration.kind)) {
        throw new Error(`Plugin "${pluginId}" registers duplicate web upstream kind "${registration.kind}"`);
      }
      for (const [otherPluginId, otherOverlay] of pluginOverlays) {
        if (otherPluginId !== pluginId && otherOverlay.has(registration.kind)) {
          throw new Error(
            `Upstream web kind "${registration.kind}" from plugin "${pluginId}" conflicts with plugin "${otherPluginId}"`,
          );
        }
      }
      staged.set(registration.kind, registration);
    }
    if (staged.size === 0) {
      if (pluginOverlays.delete(pluginId)) notifyListeners();
      return;
    }
    pluginOverlays.set(pluginId, staged);
    notifyListeners();
  },
  clearPluginOverlay(pluginId) {
    if (pluginOverlays.delete(pluginId)) notifyListeners();
  },
  setDegradedFallback(registration) {
    assertUpstreamKind(registration.kind);
    degradedFallbacks.set(registration.kind, registration);
    notifyListeners();
  },
  clearDegradedFallback(kind) {
    if (degradedFallbacks.delete(kind)) notifyListeners();
  },
  clearAllPluginStateForTesting() {
    const changed = pluginOverlays.size > 0 || degradedFallbacks.size > 0;
    pluginOverlays.clear();
    degradedFallbacks.clear();
    if (changed) notifyListeners();
  },
  getPluginOwner(kind) {
    return findPluginOverlay(kind)?.pluginId ?? null;
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshotVersion() {
    return snapshotVersion;
  },
};

export const registerUpstreamWebRegistrations = (registrations: readonly AnyUpstreamWebRegistration[]): void => {
  for (const registration of registrations) upstreamWebRegistry.register(registration);
};

export const snapshotUpstreamWebRegistryForTesting = (): readonly AnyUpstreamWebRegistration[] => [...builtins.values()];

export const replaceUpstreamWebRegistrationsForTesting = (
  registrations: readonly AnyUpstreamWebRegistration[],
): void => {
  const next = new Map<UpstreamKind, AnyUpstreamWebRegistration>();
  for (const registration of registrations) insertRegistration(next, registration);
  builtins.clear();
  pluginOverlays.clear();
  degradedFallbacks.clear();
  for (const [kind, registration] of next) builtins.set(kind, registration);
  notifyListeners();
};

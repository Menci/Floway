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
  list(): readonly AnyUpstreamWebRegistration[];
  kinds(): readonly UpstreamKind[];
}

const byKind = new Map<UpstreamKind, AnyUpstreamWebRegistration>();

const insertRegistration = (
  target: Map<UpstreamKind, AnyUpstreamWebRegistration>,
  registration: AnyUpstreamWebRegistration,
): void => {
  assertUpstreamKind(registration.kind);
  const existing = target.get(registration.kind);
  if (existing === registration) return;
  if (existing !== undefined) {
    throw new Error(`Upstream web registration "${registration.kind}" is already registered`);
  }
  target.set(registration.kind, registration);
};

export const upstreamWebRegistry: UpstreamWebRegistry = {
  register(registration) {
    insertRegistration(byKind, registration);
  },
  get(kind) {
    const registration = byKind.get(kind);
    if (registration === undefined) {
      throw new Error(`Upstream web registration "${kind}" is not registered`);
    }
    return registration;
  },
  has(kind) {
    return byKind.has(kind);
  },
  list() {
    return [...byKind.values()];
  },
  kinds() {
    return [...byKind.keys()];
  },
};

export const registerUpstreamWebRegistrations = (registrations: readonly AnyUpstreamWebRegistration[]): void => {
  for (const registration of registrations) upstreamWebRegistry.register(registration);
};

export const snapshotUpstreamWebRegistryForTesting = (): readonly AnyUpstreamWebRegistration[] => [...byKind.values()];

export const replaceUpstreamWebRegistrationsForTesting = (
  registrations: readonly AnyUpstreamWebRegistration[],
): void => {
  const next = new Map<UpstreamKind, AnyUpstreamWebRegistration>();
  for (const registration of registrations) insertRegistration(next, registration);
  byKind.clear();
  for (const [kind, registration] of next) byKind.set(kind, registration);
};

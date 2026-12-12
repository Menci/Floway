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
import type { ModelKind } from '@floway-dev/protocols/common';
import type {
  UpstreamKind,
  UpstreamMetricDisplayOptions,
  UpstreamMetricDisplaySeries,
  UpstreamMetricSample,
  UpstreamModelConfig,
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
  readonly labelKey?: 'deployment' | 'upstreamId';
}

export interface UpstreamWebPlugin<
  Kind extends UpstreamKind = UpstreamKind,
  TRecord extends UpstreamWebRecordBase & { kind: Kind } = UpstreamWebRecordBase & { kind: Kind },
  TConfig = TRecord['config'],
  TState = TRecord['state'],
> {
  readonly kind: Kind;
  readonly defaultName: string;
  readonly displayName: string;
  readonly icon: UpstreamKindIconSpec;
  readonly isOAuth?: boolean;
  readonly supportsUsageRefresh?: boolean;
  readonly supportsExternalWebSearch?: boolean;
  readonly upstreamIdField?: UpstreamIdFieldSpec;
  readonly chatEndpointKeys?: readonly ChatEndpointKey[];
  readonly supportedModelKinds?: readonly ModelKind[];
  readonly supportsRerank?: boolean;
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

export type AnyUpstreamWebPlugin = UpstreamWebPlugin<any, any, any, any>;

export const defineUpstreamWebPlugin = <
  TRecord extends UpstreamWebRecordBase & { kind: UpstreamKind },
>() => <
  const Plugin extends UpstreamWebPlugin<TRecord['kind'], TRecord, TRecord['config'], TRecord['state']>,
>(
  plugin: Plugin,
): Plugin => plugin;

export interface UpstreamWebRegistry {
  register(plugin: AnyUpstreamWebPlugin): void;
  get(kind: UpstreamKind): AnyUpstreamWebPlugin;
  has(kind: string): kind is UpstreamKind;
  list(): readonly AnyUpstreamWebPlugin[];
  kinds(): readonly UpstreamKind[];
}

export const createUpstreamWebRegistry = (
  initialPlugins: readonly AnyUpstreamWebPlugin[] = [],
): UpstreamWebRegistry => {
  const byKind = new Map<UpstreamKind, AnyUpstreamWebPlugin>();
  const register = (plugin: AnyUpstreamWebPlugin): void => {
    const existing = byKind.get(plugin.kind);
    if (existing === plugin) return;
    if (existing !== undefined) {
      throw new Error(`Upstream web plugin "${plugin.kind}" is already registered`);
    }
    byKind.set(plugin.kind, plugin);
  };
  for (const plugin of initialPlugins) register(plugin);
  return {
    register,
    get(kind) {
      const plugin = byKind.get(kind);
      if (plugin === undefined) {
        throw new Error(`Upstream web plugin "${kind}" is not registered`);
      }
      return plugin;
    },
    has(kind): kind is UpstreamKind {
      return byKind.has(kind as UpstreamKind);
    },
    list() {
      return [...byKind.values()];
    },
    kinds() {
      return [...byKind.keys()];
    },
  };
};

export const upstreamWebRegistry: UpstreamWebRegistry = createUpstreamWebRegistry();

export const registerUpstreamWebPlugins = (plugins: readonly AnyUpstreamWebPlugin[]): void => {
  for (const plugin of plugins) upstreamWebRegistry.register(plugin);
};

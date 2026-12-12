import {
  upstreamRegistry,
  type ProxyFallbackEntry,
  type UpstreamKind,
  type UpstreamModelConfig,
  type UpstreamOptionOverrides,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import {
  cloneValue,
  type AnyUpstreamControlPlanePlugin,
  type BlueprintSerializedForPlugins,
  type BlueprintUpstreamRecordBase,
  type FullSerializedForPlugins,
  type RedactedSerializedForPlugins,
  type SerializedUpstreamRecordBase,
  type UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';

const serializeBase = (upstream: UpstreamRecord): SerializedUpstreamRecordBase => ({
  id: upstream.id,
  name: upstream.name,
  enabled: upstream.enabled,
  usage_refresh_interval_minutes: upstream.usageRefreshIntervalMinutes,
  sort_order: upstream.sortOrder,
  created_at: upstream.createdAt,
  updated_at: upstream.updatedAt,
  option_overrides: { ...upstream.optionOverrides },
  option_defaults: upstreamRegistry.get(upstream.kind).defaultOptions,
  disabled_public_model_ids: [...upstream.disabledPublicModelIds],
  proxy_fallback_list: upstream.proxyFallbackList.map(entry => entry.colos === undefined
    ? { id: entry.id }
    : { id: entry.id, colos: [...entry.colos] }),
  model_prefix: upstream.modelPrefix === null ? null : cloneValue(upstream.modelPrefix),
  hue: upstream.hue,
});

const blueprintBase = (kind: UpstreamKind): BlueprintUpstreamRecordBase => ({
  id: '',
  name: '',
  enabled: false,
  usage_refresh_interval_minutes: 0,
  sort_order: 0,
  created_at: '',
  updated_at: '',
  option_overrides: {} as UpstreamOptionOverrides,
  option_defaults: upstreamRegistry.get(kind).defaultOptions,
  disabled_public_model_ids: [] as string[],
  proxy_fallback_list: [] as ProxyFallbackEntry[],
  model_prefix: null,
});

export const serializeUpstreamRedacted = <Plugins extends readonly AnyUpstreamControlPlanePlugin[]>(
  registry: UpstreamControlPlaneRegistry<Plugins>,
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
): RedactedSerializedForPlugins<Plugins> =>
  registry.get(upstream.kind).serializeRedacted(serializeBase(upstream), upstream, manualModels);

export const serializeUpstreamFull = <Plugins extends readonly AnyUpstreamControlPlanePlugin[]>(
  registry: UpstreamControlPlaneRegistry<Plugins>,
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
): FullSerializedForPlugins<Plugins> =>
  registry.get(upstream.kind).serializeFull(serializeBase(upstream), upstream, manualModels);

export const serializeUpstreamBlueprint = <Plugins extends readonly AnyUpstreamControlPlanePlugin[]>(
  registry: UpstreamControlPlaneRegistry<Plugins>,
  kind: UpstreamKind,
): BlueprintSerializedForPlugins<Plugins> =>
  registry.get(kind).serializeBlueprint(blueprintBase(kind));

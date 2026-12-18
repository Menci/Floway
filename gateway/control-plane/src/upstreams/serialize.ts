import {
  upstreamRegistry,
  type ProxyFallbackEntry,
  type UpstreamKind,
  type UpstreamModelConfig,
  type UpstreamOptionDefaults,
  type UpstreamOptionOverrides,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import {
  cloneValue,
  type AnyUpstreamControlPlaneRegistration,
  type BlueprintSerializedForUpstreams,
  type BlueprintUpstreamRecordBase,
  type FullSerializedForUpstreams,
  type RedactedSerializedForUpstreams,
  type SerializedUpstreamRecordBase,
  type UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';
import { UPSTREAM_OPTION_SPECS, type UpstreamOptionSpec } from '@floway-dev/upstream-shared';

const defaultValueForSpec = (spec: UpstreamOptionSpec): unknown => {
  switch (spec.kind) {
  case 'boolean':
    return false;
  case 'enum':
    return spec.values[0];
  case 'number':
    return spec.min ?? 0;
  case 'string':
    return '';
  case 'presetOrString':
    return { preset: spec.presets[0] };
  }
};

const buildDegradedOptionDefaults = (): UpstreamOptionDefaults => {
  const defaults: Record<string, unknown> = {};
  for (const [id, spec] of Object.entries(UPSTREAM_OPTION_SPECS)) {
    defaults[id] = defaultValueForSpec(spec);
  }
  return Object.freeze(defaults) as UpstreamOptionDefaults;
};

const DEGRADED_OPTION_DEFAULTS = buildDegradedOptionDefaults();

const serializeBase = (upstream: UpstreamRecord): SerializedUpstreamRecordBase => ({
  id: upstream.id,
  name: upstream.name,
  enabled: upstream.enabled,
  usage_refresh_interval_minutes: upstream.usageRefreshIntervalMinutes,
  sort_order: upstream.sortOrder,
  created_at: upstream.createdAt,
  updated_at: upstream.updatedAt,
  option_overrides: { ...upstream.optionOverrides },
  option_defaults: upstreamRegistry.has(upstream.kind)
    ? upstreamRegistry.get(upstream.kind).defaultOptions
    : DEGRADED_OPTION_DEFAULTS,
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

export const serializeUpstreamRedacted = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
): RedactedSerializedForUpstreams<Registrations> & { pluginUnavailable?: boolean } => {
  if (!registry.has(upstream.kind) || !upstreamRegistry.has(upstream.kind)) {
    return {
      ...serializeBase(upstream),
      kind: upstream.kind,
      config: {},
      state: null,
      pluginUnavailable: true,
    } as unknown as RedactedSerializedForUpstreams<Registrations> & { pluginUnavailable?: boolean };
  }
  return registry.get(upstream.kind).serializeRedacted(serializeBase(upstream), upstream, manualModels);
};

export const serializeUpstreamFull = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
): FullSerializedForUpstreams<Registrations> & { pluginUnavailable?: boolean } => {
  if (!registry.has(upstream.kind) || !upstreamRegistry.has(upstream.kind)) {
    return {
      ...serializeBase(upstream),
      kind: upstream.kind,
      config: cloneValue(upstream.config),
      state: null,
      pluginUnavailable: true,
    } as unknown as FullSerializedForUpstreams<Registrations> & { pluginUnavailable?: boolean };
  }
  return registry.get(upstream.kind).serializeFull(serializeBase(upstream), upstream, manualModels);
};

export const serializeUpstreamBlueprint = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  kind: UpstreamKind,
): BlueprintSerializedForUpstreams<Registrations> =>
  registry.get(kind).serializeBlueprint(blueprintBase(kind));

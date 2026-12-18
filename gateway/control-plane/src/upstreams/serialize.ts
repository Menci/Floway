import type {
  ProxyFallbackEntry,
  UpstreamKind,
  UpstreamModelConfig,
  UpstreamOptionDefaults,
  UpstreamOptionOverrides,
  UpstreamRecord,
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

const serializeBase = (
  upstream: UpstreamRecord,
  optionDefaults: UpstreamOptionDefaults,
): SerializedUpstreamRecordBase => ({
  id: upstream.id,
  name: upstream.name,
  enabled: upstream.enabled,
  usage_refresh_interval_minutes: upstream.usageRefreshIntervalMinutes,
  sort_order: upstream.sortOrder,
  created_at: upstream.createdAt,
  updated_at: upstream.updatedAt,
  option_overrides: { ...upstream.optionOverrides },
  option_defaults: optionDefaults,
  disabled_public_model_ids: [...upstream.disabledPublicModelIds],
  proxy_fallback_list: upstream.proxyFallbackList.map(entry => entry.colos === undefined
    ? { id: entry.id }
    : { id: entry.id, colos: [...entry.colos] }),
  model_prefix: upstream.modelPrefix === null ? null : cloneValue(upstream.modelPrefix),
  hue: upstream.hue,
});

const serializeDegraded = (upstream: UpstreamRecord, config: unknown) => ({
  ...serializeBase(upstream, DEGRADED_OPTION_DEFAULTS),
  kind: upstream.kind,
  config,
  state: null,
  pluginUnavailable: true,
});

const blueprintBase = (optionDefaults: UpstreamOptionDefaults): BlueprintUpstreamRecordBase => ({
  id: '',
  name: '',
  enabled: false,
  usage_refresh_interval_minutes: 0,
  sort_order: 0,
  created_at: '',
  updated_at: '',
  option_overrides: {} as UpstreamOptionOverrides,
  option_defaults: optionDefaults,
  disabled_public_model_ids: [] as string[],
  proxy_fallback_list: [] as ProxyFallbackEntry[],
  model_prefix: null,
});

export const serializeUpstreamRedacted = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
): RedactedSerializedForUpstreams<Registrations> => {
  const registration = registry.find(upstream.kind);
  if (registration === undefined) {
    return serializeDegraded(upstream, {}) as unknown as RedactedSerializedForUpstreams<Registrations>;
  }
  return registration.serializeRedacted(
    serializeBase(upstream, registration.runtime.defaultOptions),
    upstream,
    manualModels,
  );
};

export const serializeUpstreamFull = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
): FullSerializedForUpstreams<Registrations> => {
  const registration = registry.find(upstream.kind);
  if (registration === undefined) {
    return serializeDegraded(upstream, cloneValue(upstream.config)) as unknown as FullSerializedForUpstreams<Registrations>;
  }
  return registration.serializeFull(
    serializeBase(upstream, registration.runtime.defaultOptions),
    upstream,
    manualModels,
  );
};

// Backup export serialization preserves raw DB `config`, raw DB `state`, and
// `manual_models` losslessly even when the owning plugin is unavailable,
// without injecting transient runtime flags like `pluginUnavailable`.
export const serializeUpstreamForExport = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
): FullSerializedForUpstreams<Registrations> => {
  const registration = registry.find(upstream.kind);
  if (registration === undefined) {
    return {
      ...serializeBase(upstream, DEGRADED_OPTION_DEFAULTS),
      kind: upstream.kind,
      config: cloneValue(upstream.config),
      state: cloneValue(upstream.state),
      ...(manualModels.length > 0 ? { manual_models: cloneValue(manualModels) } : {}),
    } as unknown as FullSerializedForUpstreams<Registrations>;
  }
  return registration.serializeFull(
    serializeBase(upstream, registration.runtime.defaultOptions),
    upstream,
    manualModels,
  );
};

export const serializeUpstreamBlueprint = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  kind: UpstreamKind,
): BlueprintSerializedForUpstreams<Registrations> => {
  const registration = registry.get(kind);
  return registration.serializeBlueprint(blueprintBase(registration.runtime.defaultOptions));
};

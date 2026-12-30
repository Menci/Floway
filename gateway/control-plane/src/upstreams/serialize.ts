import type {
  UpstreamKind,
  UpstreamModelConfig,
  UpstreamOptionDefaults,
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

const serializeBase = (
  upstream: UpstreamRecord,
  optionDefaults: UpstreamOptionDefaults | null,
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
  ...serializeBase(upstream, null),
  kind: upstream.kind,
  config,
  state: null,
  pluginUnavailable: true,
});

export const createUpstreamBlueprintBase = (optionDefaults: UpstreamOptionDefaults): BlueprintUpstreamRecordBase => ({
  id: '',
  name: '',
  enabled: false,
  usage_refresh_interval_minutes: 0,
  sort_order: 0,
  created_at: '',
  updated_at: '',
  option_overrides: {},
  option_defaults: optionDefaults,
  disabled_public_model_ids: [],
  proxy_fallback_list: [],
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
    serializeBase(upstream, registration.runtime.optionDefaultsForRecord?.(upstream) ?? registration.runtime.defaultOptions),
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
    serializeBase(upstream, registration.runtime.optionDefaultsForRecord?.(upstream) ?? registration.runtime.defaultOptions),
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
  manualModels: readonly UpstreamModelConfig[],
): FullSerializedForUpstreams<Registrations> => {
  const registration = registry.find(upstream.kind);
  if (registration === undefined) {
    return {
      ...serializeBase(upstream, null),
      kind: upstream.kind,
      config: cloneValue(upstream.config),
      state: cloneValue(upstream.state),
      ...(manualModels.length > 0 ? { manual_models: cloneValue(manualModels) } : {}),
    } as unknown as FullSerializedForUpstreams<Registrations>;
  }
  return registration.serializeFull(
    serializeBase(upstream, registration.runtime.optionDefaultsForRecord?.(upstream) ?? registration.runtime.defaultOptions),
    upstream,
    manualModels,
  );
};

export const serializeUpstreamBlueprint = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  kind: UpstreamKind,
): BlueprintSerializedForUpstreams<Registrations> => {
  const registration = registry.get(kind);
  return registration.serializeBlueprint(createUpstreamBlueprintBase(registration.runtime.defaultOptions));
};

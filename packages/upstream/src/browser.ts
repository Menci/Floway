// Use `export type *` for types: these exports are erased at runtime.
// Export runtime functions, classes, and constants individually by name.
// Never use `export *` here: new source exports would silently expand
// the browser runtime API without an explicit review.

export type * from './flags.ts';

export {
  OPTIONAL_FLAG_IDS,
  isKnownFlagId,
  unavailableFlagIds,
  withoutUnavailableFlags,
  validateFlagOverridesRecord,
  parseFlagOverridesWire,
  resolveEffectiveFlags,
} from './flags.ts';

export type * from './join.ts';

export { validateUpstreamPath, joinBaseAndPath } from './join.ts';

export type * from './model.ts';

export { ALL_UPSTREAM_KINDS, assertUpstreamKind, UPSTREAM_HUE_DEGREES, normalizeUpstreamHue } from './model.ts';

export type * from './model-config.ts';

export {
  publicModelId,
  isRecord,
  nonEmptyStringField,
  optionalStringField,
  endpointsField,
  pricingField,
  chatField,
  opaqueBlobCompatibilityScopeField,
  modelsField,
} from './model-config.ts';

export type * from './client-profiles/profiles.ts';

export {
  CLIENT_PROFILES,
  CLIENT_PROFILE_DEFAULT_FLAGS,
  isClientProfile,
} from './client-profiles/profiles.ts';

export type * from './model-prefix.ts';

export { MODEL_PREFIX_REGEX, MODEL_PREFIX_MAX_LENGTH, normalizeModelPrefix } from './model-prefix.ts';

export { formatUpstreamMetricIdentity, groupUpstreamMetricSamples, quotaPercentDisplay, resolveUpstreamMetricDisplaySeries, upstreamMetricAxisPriority } from './upstream-metrics.ts';
export type { GroupedUpstreamMetricSamples, UpstreamMetricDisplay, UpstreamMetricDisplayOptions, UpstreamMetricDisplaySeries, UpstreamMetricLabelKey, UpstreamMetricSample, UpstreamMetricUnit } from './upstream-metrics.ts';
export { normalizeUpstreamMetricIdentity, upstreamMetricIdentityKey } from './upstream-metric-identity.ts';
export type { UpstreamMetricIdentity, UpstreamMetricLabels, UpstreamMetricLabelValue } from './upstream-metric-identity.ts';

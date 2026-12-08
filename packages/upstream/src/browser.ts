// Use `export type *` for types: these exports are erased at runtime.
// Export runtime functions, classes, and constants individually by name.
// Never use `export *` here: new source exports would silently expand
// the browser runtime API without an explicit review.

export type * from './catalog/flags.ts';

export {
  OPTIONAL_FLAG_IDS,
  hasFlag,
  isKnownFlagId,
  validateFlagOverridesRecord,
  parseFlagOverridesWire,
  resolveEffectiveFlags,
} from './catalog/flags.ts';

export type * from './catalog/join.ts';

export { validateUpstreamPath, joinBaseAndPath } from './catalog/join.ts';

export type * from './catalog/model.ts';

export { ALL_UPSTREAM_KINDS, assertUpstreamKind, UPSTREAM_HUE_DEGREES, normalizeUpstreamHue } from './catalog/model.ts';

export type * from './catalog/model-config.ts';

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
} from './catalog/model-config.ts';

export type * from './catalog/model-prefix.ts';

export { MODEL_PREFIX_REGEX, MODEL_PREFIX_MAX_LENGTH, normalizeModelPrefix } from './catalog/model-prefix.ts';

export { formatUpstreamMetricIdentity, groupUpstreamMetricSamples, quotaPercentDisplay, resolveUpstreamMetricDisplaySeries, upstreamMetricAxisPriority } from './metrics/series.ts';
export type { GroupedUpstreamMetricSamples, UpstreamMetricDisplay, UpstreamMetricDisplayOptions, UpstreamMetricDisplaySeries, UpstreamMetricLabelKey, UpstreamMetricSample, UpstreamMetricUnit } from './metrics/series.ts';
export { normalizeUpstreamMetricIdentity, upstreamMetricIdentityKey } from './metrics/identity.ts';
export type { UpstreamMetricIdentity, UpstreamMetricLabels, UpstreamMetricLabelValue } from './metrics/identity.ts';

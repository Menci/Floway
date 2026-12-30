// Mirrors `PLUGIN_ID_PATTERN` + `PLUGIN_CONTRIBUTION_SLUG_PATTERN` in
// `@floway-dev/gateway-plugins-shared` while keeping `upstreams/custom/shared`
// independent of `gateway/*`.
export const CUSTOM_METADATA_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9-]*$/;

export const isValidCustomMetadataProviderId = (value: unknown): value is string =>
  typeof value === 'string' && CUSTOM_METADATA_PROVIDER_ID_PATTERN.test(value);

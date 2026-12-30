import type { CustomAuthStyle } from './models-fetch.ts';
import type { UpstreamModelConfig } from '@floway-dev/upstream-shared';

// Mirrors `PLUGIN_ID_PATTERN` + `PLUGIN_CONTRIBUTION_SLUG_PATTERN` in
// `@floway-dev/gateway-plugins-shared` while keeping `upstreams/custom/shared`
// independent of `gateway/*`.
const CUSTOM_MODEL_METADATA_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9-]*$/;

export const isValidCustomModelMetadataProviderId = (value: unknown): value is string =>
  typeof value === 'string' && CUSTOM_MODEL_METADATA_PROVIDER_ID_PATTERN.test(value);

/**
 * Execution context passed to {@link CustomModelMetadataProvider} hooks during
 * a custom upstream `/models` refresh.
 *
 * Specialized by `@floway-dev/plugin-sdk` (import the specialized alias from
 * `@floway-dev/plugin-sdk` to bind `kv: PluginKvStore` and
 * `files: PluginFileStore`). `kv` and `files` are the same plugin-scoped stores
 * passed to `setup(ctx)`.
 */
export interface CustomModelMetadataContext<TKv = unknown, TFiles = unknown> {
  readonly upstreamId: string;
  readonly baseUrl: string;
  readonly authStyle: CustomAuthStyle;
  readonly kv: TKv;
  readonly files: TFiles;
  readonly signal?: AbortSignal;
}

/**
 * Metadata enrichment provider registered by a plugin for `custom` upstreams
 * (import the specialized alias from `@floway-dev/plugin-sdk` for typed
 * `PluginKvStore` and `PluginFileStore`).
 *
 * Attached providers run sequentially in `config.metadataProviders` order: for
 * each provider, `parseRawModel` runs over every auto-discovered model, then
 * `enrichModels` runs on the batch before moving to the next provider. Manual
 * model overrides are excluded. Missing providers, thrown errors, or invalid
 * model shapes fail the refresh.
 */
export interface CustomModelMetadataProvider<TKv = unknown, TFiles = unknown> {
  readonly id: string;
  readonly displayName: string;
  /**
   * Per-model hook inspecting one raw `/models` JSON item alongside a
   * structured clone of the normalized `parsed` `UpstreamModelConfig`.
   *
   * Returning `void`/`undefined` keeps `parsed` unchanged and discards any
   * in-place mutations. Changing `upstreamModelId` is rejected — set
   * `publicModelId` to alias a model. `rawItem` is transient and never
   * persisted on catalog models.
   */
  readonly parseRawModel?: (
    rawItem: unknown,
    parsed: UpstreamModelConfig,
    ctx: CustomModelMetadataContext<TKv, TFiles>,
  ) => UpstreamModelConfig | void | Promise<UpstreamModelConfig | void>;
  /**
   * Batch hook enriching the current auto-discovered model list (receiving
   * clones of each `UpstreamModelConfig`). Every returned model must have a
   * unique `upstreamModelId` and a unique
   * `(publicModelId(model), kindForEndpoints(model.endpoints))` pair.
   */
  readonly enrichModels?: (
    models: readonly UpstreamModelConfig[],
    ctx: CustomModelMetadataContext<TKv, TFiles>,
  ) => readonly UpstreamModelConfig[] | Promise<readonly UpstreamModelConfig[]>;
}

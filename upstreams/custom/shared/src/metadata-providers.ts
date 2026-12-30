import type { CustomAuthStyle } from './models-fetch.ts';
import type { UpstreamModelConfig } from '@floway-dev/upstream-shared';

// Mirrors `PLUGIN_ID_PATTERN` + `PLUGIN_CONTRIBUTION_SLUG_PATTERN` in
// `@floway-dev/gateway-plugins-shared` while keeping `upstreams/custom/shared`
// independent of `gateway/*`.
const CUSTOM_MODEL_METADATA_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9-]*$/;

export const isValidCustomModelMetadataProviderId = (value: unknown): value is string =>
  typeof value === 'string' && CUSTOM_MODEL_METADATA_PROVIDER_ID_PATTERN.test(value);

export interface CustomModelMetadataContext<TKv = unknown, TFiles = unknown> {
  readonly upstreamId: string;
  readonly baseUrl: string;
  readonly authStyle: CustomAuthStyle;
  readonly kv: TKv;
  readonly files: TFiles;
  readonly signal?: AbortSignal;
}

export interface CustomModelMetadataProvider<TKv = unknown, TFiles = unknown> {
  readonly id: string;
  readonly displayName: string;
  readonly parseRawModel?: (
    rawItem: unknown,
    parsed: UpstreamModelConfig,
    ctx: CustomModelMetadataContext<TKv, TFiles>,
  ) => UpstreamModelConfig | void | Promise<UpstreamModelConfig | void>;
  readonly enrichModels?: (
    models: readonly UpstreamModelConfig[],
    ctx: CustomModelMetadataContext<TKv, TFiles>,
  ) => readonly UpstreamModelConfig[] | Promise<readonly UpstreamModelConfig[]>;
}

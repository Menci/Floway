import type { CustomAuthStyle } from './models-fetch.ts';
import {
  isNamespacedContributionId,
  type PluginServerContext,
} from '@floway-dev/plugin-contracts';
import type { UpstreamModelConfig } from '@floway-dev/upstream-shared';

export const isValidCustomModelMetadataProviderId = (value: unknown): value is string =>
  typeof value === 'string' && isNamespacedContributionId(value);

/**
 * Execution context passed to a {@link CustomModelMetadataEnricher} during a
 * custom upstream `/models` refresh.
 *
 * `kv` and `files` are the same plugin-scoped stores passed to `setup(ctx)`.
 */
export interface CustomModelMetadataContext extends PluginServerContext {
  readonly upstreamId: string;
  readonly baseUrl: string;
  readonly authStyle: CustomAuthStyle;
  readonly signal: AbortSignal;
}

export interface CustomModelMetadataEntry {
  readonly model: UpstreamModelConfig;
  /**
   * Raw `/models` JSON item corresponding to `model`, or `undefined` when
   * synthesized by an earlier metadata enricher.
   */
  readonly rawItem?: unknown;
}

/**
 * Batch metadata enricher registered by a plugin for `custom` upstreams via
 * `ctx.registerCustomModelMetadata(id, enricher)`.
 *
 * Attached enrichers run sequentially in `config.metadataProviders` order,
 * excluding manual model overrides. Each entry provides a clone of the current
 * `UpstreamModelConfig` alongside its transient `rawItem` (never persisted on
 * catalog models). Every returned model must have a unique `upstreamModelId`
 * and a unique `(publicModelId(model), kindForEndpoints(model.endpoints))`
 * pair.
 */
export type CustomModelMetadataEnricher = (
  entries: readonly CustomModelMetadataEntry[],
  ctx: CustomModelMetadataContext,
) => readonly UpstreamModelConfig[] | Promise<readonly UpstreamModelConfig[]>;

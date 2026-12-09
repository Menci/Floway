import type { FlagDefaults } from './flags.ts';
import type { UpstreamModelConfig } from './model-config.ts';
import type { UpstreamModel } from './model.ts';
import type { UpstreamPipelineMap } from './pipeline/space.ts';
import type { UpstreamKind, UpstreamRecord } from './record.ts';
import type { UpstreamRuntimeRepo } from './repo.ts';
import type { UpstreamScheduledOptions } from './scheduled.ts';
import type { Fetcher } from '@floway-dev/http';

export interface UpstreamGetModelsOptions {
  readonly fetcher: Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly manualModels?: readonly UpstreamModelConfig[];
}

// Non-pipeline management surface consumed by control-plane, scheduled
// maintenance, and model-refresh callers without depending on pipeline types.
export interface UpstreamDescriptor {
  readonly kind: UpstreamKind;
  readonly defaultFlags: FlagDefaults;
  readonly getModels: (record: UpstreamRecord, options: UpstreamGetModelsOptions) => Promise<readonly UpstreamModel[]>;
  readonly runScheduledTask?: (record: UpstreamRecord, options: UpstreamScheduledOptions) => Promise<void>;
}

// Opaque upstream plugin registered into gateway data-plane dispatch.
// `pipelines` stays a static map (never a per-request factory) and gateway
// data-plane never imports concrete `@floway-dev/upstream-*` packages directly.
export interface UpstreamPlugin extends UpstreamDescriptor {
  readonly pipelines: UpstreamPipelineMap;
}

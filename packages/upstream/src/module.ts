import type { FlagDefaults } from './flags.ts';
import type { UpstreamModelConfig } from './model-config.ts';
import type { UpstreamKind, UpstreamModel, UpstreamRecord } from './model.ts';
import type { Fetcher } from './options.ts';
import type { UpstreamOperation, UpstreamPipeline, UpstreamServices } from './pipeline-facts.ts';
import type { UpstreamScheduledOptions } from './scheduled.ts';

export interface UpstreamModule {
  readonly defaultFlags: FlagDefaults;
  getModels(record: UpstreamRecord, fetcher: Fetcher, manualModels?: readonly UpstreamModelConfig[]): Promise<readonly UpstreamModel[]>;
  runScheduledTask(record: UpstreamRecord, options: UpstreamScheduledOptions): Promise<void>;
}

export type UpstreamOperationPipelines = {
  readonly [Op in UpstreamOperation]?: UpstreamPipeline<Op, UpstreamServices>;
};

export interface UpstreamPlugin extends UpstreamModule {
  readonly kind: UpstreamKind;
  readonly pipelines: UpstreamOperationPipelines;
}

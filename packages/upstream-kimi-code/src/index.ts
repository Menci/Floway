import { assertKimiCodeUpstreamRecord } from './config.ts';
import { KIMI_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { fetchKimiCodeModels } from './models.ts';
import { createKimiCodePipelines } from './pipelines/index.ts';
import { createKimiCodeService, runKimiCodeScheduledTask } from './probe.ts';
import {
  getUpstreamRuntimeRepo,
  resolveEffectiveFlags,
  type Fetcher,
  type UpstreamModule,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamScheduledOptions,
} from '@floway-dev/upstream';

const getKimiCodeModels = (record: UpstreamRecord, fetcher: Fetcher) => fetchKimiCodeModels(
  assertKimiCodeUpstreamRecord(record).config,
  fetcher,
  resolveEffectiveFlags([KIMI_CODE_DEFAULT_FLAGS, record.flagOverrides]),
);

export const kimiCodeUpstreamModule: UpstreamModule = {
  defaultFlags: KIMI_CODE_DEFAULT_FLAGS,
  getModels: getKimiCodeModels,
  runScheduledTask: (record: UpstreamRecord, options: UpstreamScheduledOptions) =>
    runKimiCodeScheduledTask(record, options),
};

export const createKimiCodePlugin = (options?: { repo?: UpstreamRuntimeRepo }): UpstreamPlugin => {
  const repo = options?.repo;
  const resolveRepo = repo === undefined ? getUpstreamRuntimeRepo : () => repo;
  const service = createKimiCodeService(resolveRepo);
  return Object.freeze({
    kind: 'kimi-code',
    defaultFlags: KIMI_CODE_DEFAULT_FLAGS,
    getModels: getKimiCodeModels,
    runScheduledTask: (record: UpstreamRecord, taskOptions: UpstreamScheduledOptions) =>
      runKimiCodeScheduledTask(record, taskOptions, resolveRepo),
    pipelines: createKimiCodePipelines(service),
  });
};

export { pricingForKimiCodePublicModelId } from './pricing.ts';
export {
  parseKimiCodeUpstreamConfig,
  assertKimiCodeUpstreamRecord,
  kimiCodeStateSurvivesConfigChange,
  type KimiCodeUpstreamConfig,
} from './config.ts';
export { readKimiCodeUpstreamState, type KimiCodeUpstreamState } from './state.ts';
export { refreshKimiCodeUsageProbe, refreshKimiCodeAccountProbe } from './probe.ts';

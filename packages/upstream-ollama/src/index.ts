import { getOllamaModels } from './catalog.ts';
import { OLLAMA_DEFAULT_FLAGS } from './defaults.ts';
import { createOllamaPipelines } from './pipelines/index.ts';
import { createOllamaActiveUsageService } from './service.ts';
import { runOllamaScheduledTask } from './usage-probe.ts';
import { getUpstreamRuntimeRepo, type UpstreamModule, type UpstreamPlugin, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

export interface CreateOllamaPluginOptions {
  readonly repo?: UpstreamRuntimeRepo;
}

export const ollamaUpstreamModule = {
  defaultFlags: OLLAMA_DEFAULT_FLAGS,
  getModels: getOllamaModels,
  runScheduledTask: (record, options) => runOllamaScheduledTask(record, options),
} satisfies UpstreamModule;

export const createOllamaPlugin = (options: CreateOllamaPluginOptions = {}): UpstreamPlugin => {
  const { repo } = options;
  const resolveRepo = repo === undefined ? getUpstreamRuntimeRepo : () => repo;
  const activeUsage = createOllamaActiveUsageService(resolveRepo);
  return Object.freeze<UpstreamPlugin>({
    kind: 'ollama',
    defaultFlags: OLLAMA_DEFAULT_FLAGS,
    getModels: getOllamaModels,
    runScheduledTask: (record, scheduledOptions) => runOllamaScheduledTask(record, scheduledOptions, resolveRepo),
    pipelines: createOllamaPipelines(activeUsage),
  });
};

export { projectOllamaManualModels } from './catalog.ts';
export { assertOllamaUpstreamRecord, parseOllamaUpstreamConfig, validateOllamaManualModels, type OllamaUpstreamConfig, type OllamaUpstreamRecord } from './config.ts';
export { pricingForOllamaModelKey } from './pricing.ts';
export { readOllamaUpstreamState, type OllamaAccountEntry, type OllamaUpstreamState } from './state.ts';
export { isOllamaUsageEnabled, refreshOllamaUsageProbe } from './usage-probe.ts';
export { fetchOllamaAccount, refreshOllamaAccount } from './account-probe.ts';

export { ollamaMetrics, resolveUpstreamMetricDisplay, resolveUpstreamMetricDisplays } from './upstream-metrics.ts';

export { readOllamaAccountUsage, type OllamaAccountUsage, type OllamaUsageData } from './account-usage.ts';

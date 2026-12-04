import { OLLAMA_DEFAULT_FLAGS } from './defaults.ts';
import { getOllamaModels } from './models.ts';
import { ollamaPipelines } from './pipelines/index.ts';
import { runOllamaScheduledTask } from './usage-probe.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const ollamaUpstreamPlugin: UpstreamPlugin = {
  kind: 'ollama',
  defaultFlags: OLLAMA_DEFAULT_FLAGS,
  pipelines: ollamaPipelines,
  getModels: getOllamaModels,
  runScheduledTask: runOllamaScheduledTask,
};

export { OLLAMA_DEFAULT_FLAGS } from './defaults.ts';
export { projectOllamaManualModels } from './models.ts';
export {
  assertOllamaUpstreamRecord,
  parseOllamaUpstreamConfig,
  validateOllamaManualModels,
  type OllamaUpstreamConfig,
  type OllamaUpstreamRecord,
} from './config.ts';
export { pricingForOllamaModelKey } from './pricing.ts';
export { readOllamaUpstreamState, type OllamaAccountEntry, type OllamaUpstreamState } from './state.ts';
export { isOllamaUsageEnabled, refreshOllamaUsageProbe } from './usage-probe.ts';
export { fetchOllamaAccount, refreshOllamaAccount } from './account-probe.ts';
export { ollamaMetrics, resolveUpstreamMetricDisplay, resolveUpstreamMetricDisplays } from './upstream-metrics.ts';
export { readOllamaAccountUsage, type OllamaAccountUsage, type OllamaUsageData } from './account-usage.ts';

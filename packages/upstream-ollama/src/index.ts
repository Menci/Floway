import { OLLAMA_DEFAULT_OPTIONS } from './defaults.ts';
import { getOllamaModels, projectOllamaManualModels } from './models.ts';
import { ollamaPipelines } from './pipelines/index.ts';
import { runOllamaScheduledTask } from './usage-probe.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const ollamaUpstreamRegistration: UpstreamRegistration = {
  kind: 'ollama',
  defaultOptions: OLLAMA_DEFAULT_OPTIONS,
  pipelines: ollamaPipelines,
  getModels: getOllamaModels,
  projectManualModels: projectOllamaManualModels,
  runScheduledTask: runOllamaScheduledTask,
};

upstreamRegistry.register(ollamaUpstreamRegistration);

export { projectOllamaManualModels } from './models.ts';
export {
  assertOllamaUpstreamRecord,
  parseOllamaUpstreamConfig,
  validateOllamaManualModels,
  type OllamaUpstreamConfig,
} from './config.ts';
export { pricingForOllamaModelId } from './pricing.ts';
export { readOllamaUpstreamState, type OllamaUpstreamState } from './state.ts';
export { isOllamaUsageEnabled, refreshOllamaUsageProbe } from './usage-probe.ts';
export { fetchOllamaAccount, refreshOllamaAccount } from './account-probe.ts';

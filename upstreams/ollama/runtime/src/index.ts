import { ollamaUpstreamRegistration } from './registration.ts';
import { upstreamRegistry } from '@floway-dev/upstream';

upstreamRegistry.register(ollamaUpstreamRegistration);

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

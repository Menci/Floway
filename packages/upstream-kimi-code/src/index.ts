import { KIMI_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { getKimiCodeModels } from './models.ts';
import { kimiCodePipelines } from './pipelines/index.ts';
import { runKimiCodeScheduledTask } from './probe.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const kimiCodeUpstreamPlugin: UpstreamPlugin = {
  kind: 'kimi-code',
  defaultFlags: KIMI_CODE_DEFAULT_FLAGS,
  pipelines: kimiCodePipelines,
  getModels: getKimiCodeModels,
  runScheduledTask: runKimiCodeScheduledTask,
};

export { pricingForKimiCodePublicModelId } from './pricing.ts';
export {
  assertKimiCodeUpstreamRecord,
  kimiCodeStateSurvivesConfigChange,
  parseKimiCodeUpstreamConfig,
  type KimiCodeUpstreamConfig,
  type KimiCodeUpstreamRecord,
} from './config.ts';
export { readKimiCodeUpstreamState, type KimiCodeUpstreamState } from './state.ts';
export { refreshKimiCodeAccountProbe, refreshKimiCodeUsageProbe } from './probe.ts';

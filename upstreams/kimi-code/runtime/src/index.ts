import { KIMI_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { getKimiCodeModels } from './models.ts';
import { kimiCodePipelines } from './pipelines/index.ts';
import { runKimiCodeScheduledTask } from './probe.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const kimiCodeUpstreamRegistration: UpstreamRegistration = {
  kind: 'kimi-code',
  defaultFlags: KIMI_CODE_DEFAULT_FLAGS,
  catalogMode: 'remote',
  pipelines: kimiCodePipelines,
  getModels: getKimiCodeModels,
  runScheduledTask: runKimiCodeScheduledTask,
};

upstreamRegistry.register(kimiCodeUpstreamRegistration);

export { pricingForKimiCodePublicModelId } from './pricing.ts';
export { parseKimiCodeUpstreamConfig, assertKimiCodeUpstreamRecord, kimiCodeStateSurvivesConfigChange, type KimiCodeUpstreamConfig } from './config.ts';
export { readKimiCodeUpstreamState, type KimiCodeUpstreamState } from '@floway-dev/upstream-kimi-code-shared';
export { refreshKimiCodeUsageProbe, refreshKimiCodeAccountProbe } from './probe.ts';

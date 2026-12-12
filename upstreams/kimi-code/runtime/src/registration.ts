import { KIMI_CODE_DEFAULT_OPTIONS } from './defaults.ts';
import { getKimiCodeModels } from './models.ts';
import { kimiCodePipelines } from './pipelines/index.ts';
import { runKimiCodeScheduledTask } from './probe.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';

export const kimiCodeUpstreamRegistration: UpstreamRegistration = {
  kind: 'kimi-code',
  defaultOptions: KIMI_CODE_DEFAULT_OPTIONS,
  catalogMode: 'remote',
  pipelines: kimiCodePipelines,
  getModels: getKimiCodeModels,
  runScheduledTask: runKimiCodeScheduledTask,
};

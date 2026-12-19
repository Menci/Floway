import { assertOllamaUpstreamRecord } from './config.ts';
import { OLLAMA_DEFAULT_OPTIONS } from './defaults.ts';
import { getOllamaModels, projectOllamaManualModels } from './models.ts';
import { ollamaPipelines } from './pipelines/index.ts';
import { runOllamaScheduledTask } from './usage-probe.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';
import { resolveUpstreamMetricDisplay } from '@floway-dev/upstream-ollama-shared';

export const ollamaUpstreamRegistration: UpstreamRegistration = {
  kind: 'ollama',
  defaultOptions: OLLAMA_DEFAULT_OPTIONS,
  catalogMode: 'hybrid',
  sameRemoteConnection: (previous, next) => {
    const prevCfg = assertOllamaUpstreamRecord(previous).config;
    const nextCfg = assertOllamaUpstreamRecord(next).config;
    return prevCfg.baseUrl === nextCfg.baseUrl && prevCfg.apiKey === nextCfg.apiKey;
  },
  pipelines: ollamaPipelines,
  getModels: getOllamaModels,
  projectManualModels: projectOllamaManualModels,
  resolveMetricDisplay: resolveUpstreamMetricDisplay,
  runScheduledTask: runOllamaScheduledTask,
};

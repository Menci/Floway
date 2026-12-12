import { OLLAMA_DEFAULT_OPTIONS } from './defaults.ts';
import { getOllamaModels, projectOllamaManualModels } from './models.ts';
import { ollamaPipelines } from './pipelines/index.ts';
import { runOllamaScheduledTask } from './usage-probe.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';

export const ollamaUpstreamRegistration: UpstreamRegistration = {
  kind: 'ollama',
  defaultOptions: OLLAMA_DEFAULT_OPTIONS,
  pipelines: ollamaPipelines,
  getModels: getOllamaModels,
  projectManualModels: projectOllamaManualModels,
  runScheduledTask: runOllamaScheduledTask,
};

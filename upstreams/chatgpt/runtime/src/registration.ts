import { CHATGPT_DEFAULT_OPTIONS } from './defaults.ts';
import { chatgptCodexModelMetadata, getChatGPTModels } from './models.ts';
import { chatgptPipelines } from './pipelines/index.ts';
import { runChatGPTScheduledTask } from './usage-probe.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';

export const chatgptUpstreamRegistration: UpstreamRegistration = {
  kind: 'chatgpt',
  defaultOptions: CHATGPT_DEFAULT_OPTIONS,
  catalogMode: 'remote',
  pipelines: chatgptPipelines,
  getModels: getChatGPTModels,
  runScheduledTask: runChatGPTScheduledTask,
  codexModelMetadata: chatgptCodexModelMetadata,
};

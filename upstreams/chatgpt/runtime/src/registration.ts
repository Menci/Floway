import { CHATGPT_DEFAULT_OPTIONS } from './defaults.ts';
import { getChatGPTModels } from './models.ts';
import { chatgptPipelines } from './pipelines/index.ts';
import { readChatGPTMetricResetAt } from './quota.ts';
import { runChatGPTScheduledTask } from './usage-probe.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';
import { resolveUpstreamMetricDisplay } from '@floway-dev/upstream-chatgpt-shared';

export const chatgptUpstreamRegistration: UpstreamRegistration = {
  kind: 'chatgpt',
  defaultOptions: CHATGPT_DEFAULT_OPTIONS,
  catalogMode: 'remote',
  resolveUpstreamMetricDisplay,
  readUpstreamMetricResetAt: readChatGPTMetricResetAt,
  pipelines: chatgptPipelines,
  getModels: getChatGPTModels,
  runScheduledTask: runChatGPTScheduledTask,
};

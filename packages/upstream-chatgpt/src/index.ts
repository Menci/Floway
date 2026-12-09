import { CHATGPT_DEFAULT_FLAGS } from './defaults.ts';
import { getChatGPTModels } from './models.ts';
import { chatgptPipelines } from './pipelines/index.ts';
import { runChatGPTScheduledTask } from './usage-probe.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const chatgptUpstreamPlugin: UpstreamPlugin = {
  kind: 'chatgpt',
  defaultFlags: CHATGPT_DEFAULT_FLAGS,
  pipelines: chatgptPipelines,
  getModels: getChatGPTModels,
  runScheduledTask: runChatGPTScheduledTask,
};

export * from './access-token.ts';
export * from './auth/credential.ts';
export * from './auth/import.ts';
export * from './auth/oauth.ts';
export * from './constants.ts';
export * from './config.ts';
export * from './state.ts';
export * from './quota.ts';
export * from './rate-limit-resets.ts';
export { pricingForChatGPTPublicModelId } from './pricing.ts';
export { chatgptCodexModelMetadata, type ChatGPTCodexModelMetadata } from './models.ts';

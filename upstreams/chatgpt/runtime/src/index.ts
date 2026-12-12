import { CHATGPT_DEFAULT_FLAGS } from './defaults.ts';
import { chatgptCodexModelMetadata, getChatGPTModels } from './models.ts';
import { chatgptPipelines } from './pipelines/index.ts';
import { runChatGPTScheduledTask } from './usage-probe.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const chatgptUpstreamRegistration: UpstreamRegistration = {
  kind: 'chatgpt',
  defaultFlags: CHATGPT_DEFAULT_FLAGS,
  catalogMode: 'remote',
  pipelines: chatgptPipelines,
  getModels: getChatGPTModels,
  runScheduledTask: runChatGPTScheduledTask,
  codexModelMetadata: chatgptCodexModelMetadata,
};

upstreamRegistry.register(chatgptUpstreamRegistration);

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

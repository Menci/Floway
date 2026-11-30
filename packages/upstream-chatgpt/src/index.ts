import { createChatGPTInFlightEnsures } from './access-token.ts';
import { getChatGPTModels } from './catalog.ts';
import { CHATGPT_DEFAULT_FLAGS } from './defaults.ts';
import { createChatGPTPipelines } from './pipelines/index.ts';
import { createChatGPTService } from './service.ts';
import { runChatGPTScheduledTask } from './usage-probe.ts';
import {
  getUpstreamRuntimeRepo,
  type UpstreamModule,
  type UpstreamPlugin,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

export interface CreateChatGPTPluginOptions {
  readonly repo?: UpstreamRuntimeRepo;
}

export const chatgptUpstreamModule: UpstreamModule = {
  defaultFlags: CHATGPT_DEFAULT_FLAGS,
  getModels: (record, fetcher) => getChatGPTModels(record, fetcher),
  runScheduledTask: (record, options) => runChatGPTScheduledTask(record, options),
};

export const createChatGPTPlugin = (options: CreateChatGPTPluginOptions = {}): UpstreamPlugin => {
  const { repo } = options;
  const resolveRepo = repo === undefined ? getUpstreamRuntimeRepo : () => repo;
  const inFlight = createChatGPTInFlightEnsures();
  const service = createChatGPTService(resolveRepo, inFlight);
  return Object.freeze<UpstreamPlugin>({
    kind: 'chatgpt',
    defaultFlags: CHATGPT_DEFAULT_FLAGS,
    getModels: (record, fetcher) => getChatGPTModels(record, fetcher, resolveRepo, inFlight),
    runScheduledTask: (record, taskOptions) => runChatGPTScheduledTask(record, taskOptions, resolveRepo, inFlight),
    pipelines: createChatGPTPipelines(service),
  });
};

export {
  ChatGPTAccessOnlyCredentialError,
  chatgptPlanObservation,
  ensureChatGPTAccessToken,
  invalidateChatGPTAccessToken,
  isChatGPTAccessTokenUsable,
  mintChatGPTAccessToken,
  putChatGPTAccessToken,
  type ChatGPTAccessTokenEntry,
  type ChatGPTAccessTokenLogger,
  type ChatGPTAccessTokenStoreOptions,
  type ChatGPTPlanObservation,
  type EnsureChatGPTAccessTokenOptions,
} from './access-token.ts';
export * from './auth/credential.ts';
export * from './auth/import.ts';
export * from './auth/oauth.ts';
export * from './constants.ts';
export * from './config.ts';
export * from './state.ts';
export * from './quota.ts';
export * from './rate-limit-resets.ts';
export { pricingForChatGPTModelKey } from './pricing.ts';
export { chatgptCodexModelMetadata, type ChatGPTCodexModelMetadata } from './models.ts';

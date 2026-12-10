import { COPILOT_DEFAULT_FLAGS } from './defaults.ts';
import { getCopilotModels } from './models.ts';
import { copilotPipelines } from './pipelines/index.ts';
import { runCopilotScheduledTask } from './scheduled.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const copilotUpstreamRegistration: UpstreamRegistration = {
  kind: 'copilot',
  defaultFlags: COPILOT_DEFAULT_FLAGS,
  pipelines: copilotPipelines,
  getModels: getCopilotModels,
  runScheduledTask: runCopilotScheduledTask,
};

upstreamRegistry.register(copilotUpstreamRegistration);

export {
  clearInProcessCopilotTokenCache,
  exchangeCopilotToken,
} from './auth.ts';
export { fetchGitHubUser, pollGitHubDeviceFlow, startGitHubDeviceFlow } from './github-device-flow.ts';
export { normalizeGitHubHost } from './github-host.ts';
export { pricingForCopilotPublicModelId } from './pricing.ts';
export {
  fetchCopilotUsage,
  projectCopilotSeat,
  projectCopilotUsageResponse,
  putCopilotQuota,
  putCopilotSeat,
  type CopilotQuotaDetail,
  type CopilotQuotaSnapshot,
  type CopilotSeat,
  type CopilotUsageResponse,
} from './quota.ts';
export {
  assertCopilotUpstreamRecord,
  parseCopilotUpstreamConfig,
  type CopilotUpstreamConfig,
  type CopilotUpstreamUser,
} from './config.ts';
export {
  assertCopilotUpstreamState,
  emptyCopilotUpstreamState,
  readCopilotUpstreamState,
  type CopilotQuotaSnapshotEntry,
  type CopilotSeatEntry,
  type CopilotTokenEntry,
  type CopilotUpstreamState,
} from './state.ts';

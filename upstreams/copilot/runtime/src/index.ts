import { assertCopilotUpstreamRecord } from './config.ts';
import { COPILOT_DEFAULT_FLAGS } from './defaults.ts';
import { getCopilotModels } from './models.ts';
import { copilotPipelines } from './pipelines/index.ts';
import {
  fetchCopilotUsage,
  projectCopilotSeat,
  projectCopilotUsageResponse,
  putCopilotQuota,
  putCopilotSeat,
  type CopilotUsageResponse,
} from './quota.ts';
import { readCopilotUpstreamState } from './state.ts';
import {
  runScheduledUsageRefresh,
  upstreamRegistry,
  type UpstreamRecord,
  type UpstreamRegistration,
  type UpstreamScheduledOptions,
} from '@floway-dev/upstream';

const runCopilotScheduledTask = async (record: UpstreamRecord, options: UpstreamScheduledOptions): Promise<void> => {
  const snapshot = readCopilotUpstreamState(record.state).quotaSnapshot;
  await runScheduledUsageRefresh(record, options, snapshot?.fetchedAt ?? null, async (fetcher, repo) => {
    const { config } = assertCopilotUpstreamRecord(record);
    const response = await fetchCopilotUsage(config.githubHost, config.githubToken, fetcher);
    if (!response.ok) throw new Error(`Copilot usage returned ${response.status}: ${(await response.text()).slice(0, 256)}`);
    const body = await response.json() as CopilotUsageResponse;
    const now = new Date();
    const quota = projectCopilotUsageResponse(body, now);
    const seat = projectCopilotSeat(body, now);
    if (quota !== null) await putCopilotQuota(record.id, quota, repo);
    if (seat !== null) await putCopilotSeat(record.id, seat, repo);
  });
};

export const copilotUpstreamRegistration: UpstreamRegistration = {
  kind: 'copilot',
  defaultFlags: COPILOT_DEFAULT_FLAGS,
  catalogMode: 'remote',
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

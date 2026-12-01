import { assertCopilotUpstreamRecord } from './config.ts';
import {
  fetchCopilotUsage,
  projectCopilotSeat,
  projectCopilotUsageResponse,
  putCopilotQuotaWithRepo,
  putCopilotSeatWithRepo,
  type CopilotUsageResponse,
} from './quota.ts';
import { readCopilotUpstreamState } from './state.ts';
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  getUpstreamRuntimeRepo,
  runScheduledUsageRefresh,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamScheduledOptions,
} from '@floway-dev/upstream';

const parseCopilotUsageResponse = (value: unknown): CopilotUsageResponse => {
  if (!isJsonObject(value)) throw new TypeError('Copilot usage response must be a JSON object');
  const response: CopilotUsageResponse = {};
  if (typeof value.access_type_sku === 'string') response.access_type_sku = value.access_type_sku;
  if (typeof value.copilot_plan === 'string') response.copilot_plan = value.copilot_plan;
  if (typeof value.quota_reset_date_utc === 'string') response.quota_reset_date_utc = value.quota_reset_date_utc;
  if (isJsonObject(value.quota_snapshots)) {
    const snapshots: NonNullable<CopilotUsageResponse['quota_snapshots']> = {};
    for (const [quotaId, entry] of Object.entries(value.quota_snapshots)) {
      if (!isJsonObject(entry)) continue;
      snapshots[quotaId] = {
        ...(typeof entry.entitlement === 'number' ? { entitlement: entry.entitlement } : {}),
        ...(typeof entry.overage_count === 'number' ? { overage_count: entry.overage_count } : {}),
        ...(typeof entry.overage_permitted === 'boolean' ? { overage_permitted: entry.overage_permitted } : {}),
        ...(typeof entry.percent_remaining === 'number' ? { percent_remaining: entry.percent_remaining } : {}),
        ...(typeof entry.quota_remaining === 'number' ? { quota_remaining: entry.quota_remaining } : {}),
        ...(typeof entry.unlimited === 'boolean' ? { unlimited: entry.unlimited } : {}),
      };
    }
    response.quota_snapshots = snapshots;
  }
  return response;
};

export const runCopilotScheduledTask = async (
  record: UpstreamRecord,
  options: UpstreamScheduledOptions,
  repo?: UpstreamRuntimeRepo,
): Promise<void> => {
  const copilot = assertCopilotUpstreamRecord(record);
  const snapshot = readCopilotUpstreamState(copilot.state).quotaSnapshot;
  await runScheduledUsageRefresh(copilot, options, snapshot?.fetchedAt ?? null, async (fresh, fetcher) => {
    const { config } = assertCopilotUpstreamRecord(fresh);
    const response = await fetchCopilotUsage(config.githubHost, config.githubToken, fetcher);
    if (!response.ok) throw new Error(`Copilot usage returned ${response.status}: ${(await response.text()).slice(0, 256)}`);
    const body = parseCopilotUsageResponse(await response.json());
    const now = new Date();
    const quota = projectCopilotUsageResponse(body, now);
    const seat = projectCopilotSeat(body, now);
    const targetRepo = repo ?? getUpstreamRuntimeRepo();
    if (quota !== null) await putCopilotQuotaWithRepo(targetRepo, fresh.id, quota);
    if (seat !== null) await putCopilotSeatWithRepo(targetRepo, fresh.id, seat);
  });
};

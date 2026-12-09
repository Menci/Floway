import type { UpstreamRecord } from './record.ts';
import type { UpstreamRuntimeRepo } from './repo.ts';
import type { Fetcher } from '@floway-dev/http';

export interface UpstreamScheduledOptions {
  readonly fetcher: (record: UpstreamRecord) => Promise<Fetcher | null>;
  readonly repo: UpstreamRuntimeRepo;
}

export const runScheduledUsageRefresh = async (
  record: UpstreamRecord,
  options: UpstreamScheduledOptions,
  lastObservedAt: number | null,
  refresh: (fetcher: Fetcher, repo: UpstreamRuntimeRepo) => Promise<unknown>,
): Promise<void> => {
  const intervalMs = record.usageRefreshIntervalMinutes * 60_000;
  if (!record.enabled || !record.usageRefreshIntervalMinutes
    || (lastObservedAt !== null && Date.now() - lastObservedAt < intervalMs)) return;
  const fetcher = await options.fetcher(record);
  if (fetcher === null) return;
  await refresh(fetcher, options.repo);
};

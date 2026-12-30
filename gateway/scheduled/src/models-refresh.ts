import {
  listDueModelsRefresh,
  refreshAllUpstreamModels,
  refreshModels,
} from '@floway-dev/gateway-catalog';
import type { WithPluginLease } from '@floway-dev/gateway-plugins-shared';
import { getRepo } from '@floway-dev/gateway-repo';
import type { BackgroundScheduler } from '@floway-dev/platform';

export const scheduleModelsCacheRefreshes = async (
  runtimeLocation: string | null,
  scheduler: BackgroundScheduler,
  withPluginLease?: WithPluginLease,
): Promise<void> => {
  if (withPluginLease !== undefined) {
    scheduler(refreshAllUpstreamModels(runtimeLocation, withPluginLease));
    return;
  }
  const candidates = await listDueModelsRefresh(getRepo(), Date.now());
  for (const candidate of candidates) {
    scheduler(refreshModels({ upstreamId: candidate.id, version: candidate.version }, runtimeLocation));
  }
};

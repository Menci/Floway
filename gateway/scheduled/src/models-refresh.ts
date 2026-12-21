import {
  listDueModelsRefresh,
  refreshAllUpstreamModels,
  refreshModels,
  type WithUpstreamKind,
} from '@floway-dev/gateway-catalog';
import { getRepo } from '@floway-dev/gateway-repo';
import type { BackgroundScheduler } from '@floway-dev/platform';

export const scheduleModelsCacheRefreshes = async (
  runtimeLocation: string | null,
  scheduler: BackgroundScheduler,
  withUpstreamKind?: WithUpstreamKind,
): Promise<void> => {
  if (withUpstreamKind !== undefined) {
    scheduler(refreshAllUpstreamModels(runtimeLocation, withUpstreamKind));
    return;
  }
  const candidates = await listDueModelsRefresh(getRepo(), Date.now());
  for (const candidate of candidates) {
    scheduler(refreshModels({ upstreamId: candidate.id, version: candidate.version }, runtimeLocation));
  }
};

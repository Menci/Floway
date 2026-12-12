import { refreshModels } from '@floway-dev/gateway-catalog';
import { getRepo, MODEL_CATALOG_REVISION } from '@floway-dev/gateway-repo';
import type { BackgroundScheduler } from '@floway-dev/platform';

export const scheduleModelsCacheRefreshes = async (runtimeLocation: string | null, scheduler: BackgroundScheduler): Promise<void> => {
  const candidates = await getRepo().upstreams.listDueModelsRefresh(MODEL_CATALOG_REVISION, Date.now());
  for (const candidate of candidates) {
    scheduler(refreshModels({ upstreamId: candidate.id, version: candidate.version }, runtimeLocation));
  }
};

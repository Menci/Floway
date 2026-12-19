import { refreshModels } from '../src/upstreams/models-refresh.ts';
import { getRepo } from '@floway-dev/gateway-repo';

export const warmModelsForTest = async (): Promise<void> => {
  const upstreams = await getRepo().upstreams.list();
  await Promise.allSettled(upstreams.map(async upstream =>
    await refreshModels({ upstreamId: upstream.id, version: upstream.version }, 'TEST')));
};

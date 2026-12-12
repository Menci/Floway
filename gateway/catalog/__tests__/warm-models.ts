import '@floway-dev/upstream-azure';
import '@floway-dev/upstream-chatgpt';
import '@floway-dev/upstream-claude-code';
import '@floway-dev/upstream-copilot';
import '@floway-dev/upstream-custom';
import '@floway-dev/upstream-kimi-code';
import '@floway-dev/upstream-ollama';
import '@floway-dev/upstream-vertex';
import { refreshModels } from '../src/upstreams/models-refresh.ts';
import { getRepo } from '@floway-dev/gateway-repo';

export const warmModelsForTest = async (): Promise<void> => {
  const upstreams = await getRepo().upstreams.list();
  await Promise.allSettled(upstreams.map(async upstream =>
    await refreshModels({ upstreamId: upstream.id, version: upstream.version }, 'TEST')));
};

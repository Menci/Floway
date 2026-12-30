import { getRepo } from '@floway-dev/gateway-repo';
import { getFileStore } from '@floway-dev/platform';

const PLUGIN_STORAGE_SWEEP_BATCH_SIZE = 500;
const PLUGIN_STORAGE_SWEEP_MAX_BATCHES = 20;

export const sweepExpiredPluginStorage = async (nowMs: number): Promise<void> => {
  const storage = getRepo().pluginStorage;
  for (let batch = 0; batch < PLUGIN_STORAGE_SWEEP_MAX_BATCHES; batch++) {
    const deleted = await storage.kvDeleteExpired(nowMs, PLUGIN_STORAGE_SWEEP_BATCH_SIZE);
    if (deleted < PLUGIN_STORAGE_SWEEP_BATCH_SIZE) break;
  }

  const fileStore = getFileStore();
  for (let batch = 0; batch < PLUGIN_STORAGE_SWEEP_MAX_BATCHES; batch++) {
    const storageKeys = await storage.fileDeleteExpired(nowMs, PLUGIN_STORAGE_SWEEP_BATCH_SIZE);
    if (storageKeys.length === 0) break;
    await fileStore.deleteKeys(storageKeys);
    if (storageKeys.length < PLUGIN_STORAGE_SWEEP_BATCH_SIZE) break;
  }
};

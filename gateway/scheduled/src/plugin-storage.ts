import { getRepo } from '@floway-dev/gateway-repo';
import { getFileStore } from '@floway-dev/platform';

const PLUGIN_STORAGE_SWEEP_BATCH_SIZE = 500;
const PLUGIN_STORAGE_SWEEP_MAX_BATCHES = 20;

export interface PluginStorageSweepResult {
  readonly kvDeleted: number;
  readonly filesDeleted: number;
}

export const sweepExpiredPluginStorage = async (nowMs: number): Promise<PluginStorageSweepResult> => {
  const storage = getRepo().pluginStorage;
  let kvDeleted = 0;
  for (let batch = 0; batch < PLUGIN_STORAGE_SWEEP_MAX_BATCHES; batch++) {
    const deleted = await storage.kvDeleteExpired(nowMs, PLUGIN_STORAGE_SWEEP_BATCH_SIZE);
    kvDeleted += deleted;
    if (deleted < PLUGIN_STORAGE_SWEEP_BATCH_SIZE) break;
  }

  let filesDeleted = 0;
  const fileStore = getFileStore();
  for (let batch = 0; batch < PLUGIN_STORAGE_SWEEP_MAX_BATCHES; batch++) {
    const storageKeys = await storage.fileTakeExpired(nowMs, PLUGIN_STORAGE_SWEEP_BATCH_SIZE);
    if (storageKeys.length === 0) break;
    await fileStore.deleteKeys(storageKeys);
    filesDeleted += storageKeys.length;
    if (storageKeys.length < PLUGIN_STORAGE_SWEEP_BATCH_SIZE) break;
  }

  return { kvDeleted, filesDeleted };
};

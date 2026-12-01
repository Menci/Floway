import { projectAzureModels } from './catalog.ts';
import { assertAzureUpstreamRecord } from './config.ts';
import { AZURE_DEFAULT_FLAGS } from './defaults.ts';
import { azurePipelines } from './pipelines/index.ts';
import type { UpstreamModule, UpstreamPlugin } from '@floway-dev/upstream';

const plugin: UpstreamPlugin = {
  kind: 'azure',
  defaultFlags: AZURE_DEFAULT_FLAGS,
  getModels: async (record, _fetcher, manualModels = []) => projectAzureModels(record, manualModels),
  runScheduledTask: async record => {
    assertAzureUpstreamRecord(record);
  },
  pipelines: azurePipelines,
};

export const azurePlugin: UpstreamPlugin = Object.freeze(plugin);
export const azureUpstreamModule: UpstreamModule = azurePlugin;

export { assertAzureUpstreamRecord, validateAzureManualModels, type AzureUpstreamConfig } from './config.ts';
export { projectAzureModels } from './catalog.ts';

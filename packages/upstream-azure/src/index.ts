import { AZURE_DEFAULT_FLAGS } from './defaults.ts';
import { projectAzureModels } from './models.ts';
import { azurePipelines } from './pipelines/index.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const azureUpstreamPlugin: UpstreamPlugin = {
  kind: 'azure',
  defaultFlags: AZURE_DEFAULT_FLAGS,
  pipelines: azurePipelines,
  getModels: (record, { manualModels = [] }) => Promise.resolve(projectAzureModels(record, manualModels)),
  runScheduledTask: async () => {},
};

export {
  assertAzureUpstreamRecord,
  parseAzureUpstreamConfig,
  validateAzureManualModels,
  type AzureUpstreamConfig,
  type AzureUpstreamRecord,
} from './config.ts';
export { AZURE_DEFAULT_FLAGS } from './defaults.ts';
export { projectAzureModels } from './models.ts';

import { AZURE_DEFAULT_FLAGS } from './defaults.ts';
import { projectAzureModels } from './models.ts';
import { azurePipelines } from './pipelines/index.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const azureUpstreamRegistration: UpstreamRegistration = {
  kind: 'azure',
  defaultFlags: AZURE_DEFAULT_FLAGS,
  catalogMode: 'local-manual',
  pipelines: azurePipelines,
  getModels: (record, { manualModels = [] }) => Promise.resolve(projectAzureModels(record, manualModels)),
  projectManualModels: projectAzureModels,
};

upstreamRegistry.register(azureUpstreamRegistration);

export {
  assertAzureUpstreamRecord,
  validateAzureManualModels,
  type AzureUpstreamConfig,
  type AzureUpstreamRecord,
} from './config.ts';
export { projectAzureModels } from './models.ts';

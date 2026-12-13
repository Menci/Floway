import { AZURE_DEFAULT_OPTIONS } from './defaults.ts';
import { projectAzureModels } from './models.ts';
import { azureOpenAIResponsesSessionPolicy, azurePipelines } from './pipelines/index.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';

export const azureUpstreamRegistration: UpstreamRegistration = {
  kind: 'azure',
  defaultOptions: AZURE_DEFAULT_OPTIONS,
  catalogMode: 'local-manual',
  pipelines: azurePipelines,
  openaiResponsesSessionPolicy: azureOpenAIResponsesSessionPolicy,
  getModels: (record, { manualModels = [] }) => Promise.resolve(projectAzureModels(record, manualModels)),
  projectManualModels: projectAzureModels,
};

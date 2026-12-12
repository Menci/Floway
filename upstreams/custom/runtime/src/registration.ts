import { assertCustomUpstreamRecord } from './config.ts';
import { CUSTOM_DEFAULT_OPTIONS } from './defaults.ts';
import { fetchCustomModels } from './fetch-models.ts';
import { projectCustomManualModels, projectCustomModels } from './models.ts';
import { customPipelines } from './pipelines/index.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';

export const customUpstreamRegistration: UpstreamRegistration = {
  kind: 'custom',
  defaultOptions: CUSTOM_DEFAULT_OPTIONS,
  pipelines: customPipelines,
  getModels: async (record, { fetcher, manualModels = [] }) => {
    const { config } = assertCustomUpstreamRecord(record);
    if (!config.modelsFetch.enabled) return projectCustomModels(record, manualModels);
    const response = await fetchCustomModels(config, fetcher);
    return projectCustomModels(record, manualModels, response);
  },
  projectManualModels: projectCustomManualModels,
};

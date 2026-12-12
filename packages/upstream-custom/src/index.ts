import { assertCustomUpstreamRecord } from './config.ts';
import { CUSTOM_DEFAULT_OPTIONS } from './defaults.ts';
import { fetchCustomModels } from './fetch-models.ts';
import { projectCustomManualModels, projectCustomModels } from './models.ts';
import { customPipelines } from './pipelines/index.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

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

upstreamRegistry.register(customUpstreamRegistration);

export {
  assertCustomUpstreamRecord,
  validateCustomManualModels,
  type CustomAuthStyle,
  type CustomIngressHeaderRule,
  type CustomModelsFetch,
  type CustomUpstreamConfig,
  type CustomUpstreamRecord,
} from './config.ts';
export { fetchCustomModels, type CustomModelsResponse, type CustomRawModel } from './fetch-models.ts';
export { projectCustomManualModels, projectCustomModels } from './models.ts';
export { CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS } from './retention.ts';

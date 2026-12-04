import { assertCustomUpstreamRecord } from './config.ts';
import { CUSTOM_DEFAULT_FLAGS } from './defaults.ts';
import { fetchCustomModels } from './fetch-models.ts';
import { projectCustomModels } from './models.ts';
import { customPipelines } from './pipelines/index.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const customUpstreamPlugin: UpstreamPlugin = {
  kind: 'custom',
  defaultFlags: CUSTOM_DEFAULT_FLAGS,
  pipelines: customPipelines,
  getModels: async (record, { fetcher, manualModels = [] }) => {
    const { config } = assertCustomUpstreamRecord(record);
    if (!config.modelsFetch.enabled) return projectCustomModels(record, manualModels);
    const response = await fetchCustomModels(config, fetcher);
    return projectCustomModels(record, manualModels, response);
  },
  runScheduledTask: async () => {},
};

export {
  assertCustomUpstreamRecord,
  parseCustomUpstreamConfig,
  validateCustomManualModels,
  type CustomAuthStyle,
  type CustomIngressHeaderRule,
  type CustomModelsFetch,
  type CustomUpstreamConfig,
  type CustomUpstreamRecord,
} from './config.ts';
export { CUSTOM_DEFAULT_FLAGS } from './defaults.ts';
export { fetchCustomModels, type CustomModelsResponse, type CustomRawModel } from './fetch-models.ts';
export { projectCustomManualModels, projectCustomModels } from './models.ts';

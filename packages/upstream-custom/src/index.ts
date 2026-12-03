import { CUSTOM_DEFAULT_FLAGS } from './defaults.ts';
import { getCustomModels } from './models.ts';
import { customPipelines } from './pipelines/index.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const customUpstreamPlugin: UpstreamPlugin = {
  kind: 'custom',
  defaultFlags: CUSTOM_DEFAULT_FLAGS,
  pipelines: customPipelines,
  getModels: getCustomModels,
};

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

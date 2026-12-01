import { getCustomModels } from './catalog.ts';
import { assertCustomUpstreamRecord } from './config.ts';
import { CUSTOM_DEFAULT_FLAGS } from './defaults.ts';
import { customPipelines } from './pipelines/index.ts';
import type { UpstreamModule, UpstreamPlugin, UpstreamRecord, UpstreamScheduledOptions } from '@floway-dev/upstream';

export const customPlugin: UpstreamPlugin = {
  kind: 'custom',
  defaultFlags: CUSTOM_DEFAULT_FLAGS,
  getModels: getCustomModels,
  async runScheduledTask(record: UpstreamRecord, _options: UpstreamScheduledOptions): Promise<void> {
    assertCustomUpstreamRecord(record);
  },
  pipelines: customPipelines,
};

export const customUpstreamModule: UpstreamModule = customPlugin;

export { projectCustomManualModels, projectCustomModels } from './catalog.ts';
export {
  assertCustomUpstreamRecord,
  validateCustomManualModels,
  type CustomAuthStyle,
  type CustomIngressHeaderRule,
  type CustomModelsFetch,
  type CustomUpstreamConfig,
} from './config.ts';
export { fetchCustomModels, type CustomModelsResponse, type CustomRawModel } from './fetch-models.ts';

import { assertCustomUpstreamRecord, parseCustomConfigFromSnapshot } from './config.ts';
import { CUSTOM_DEFAULT_FLAGS } from './defaults.ts';
import { fetchCustomModels } from './fetch-models.ts';
import { projectCustomManualModels, projectCustomModels } from './models.ts';
import { customPipelines } from './pipelines/index.ts';
import { getHeaders } from '@floway-dev/pipeline';
import { hasFlag, upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const customUpstreamRegistration: UpstreamRegistration = {
  kind: 'custom',
  defaultFlags: CUSTOM_DEFAULT_FLAGS,
  pipelines: customPipelines,
  getModels: async (record, { fetcher, manualModels = [] }) => {
    const { config } = assertCustomUpstreamRecord(record);
    if (!config.modelsFetch.enabled) return projectCustomModels(record, manualModels);
    const response = await fetchCustomModels(config, fetcher);
    return projectCustomModels(record, manualModels, response);
  },
  projectManualModels: projectCustomManualModels,
  supportsOpenAIResponsesPreviousResponse: (upstream, model) =>
    !hasFlag(model, 'openai-responses-store-false')
    && parseCustomConfigFromSnapshot(upstream).openaiResponsesRetentionSeconds > 0,
  getOpenAIResponsesStateScopeHeaders: (upstream, inboundHeaders) => {
    const { ingressHeadersRules } = parseCustomConfigFromSnapshot(upstream);
    const scopeHeaders: Array<readonly [string, string]> = [];
    for (const rule of ingressHeadersRules) {
      if (rule.value !== null) continue;
      const key = rule.key.toLowerCase();
      for (const value of getHeaders(inboundHeaders, key)) {
        scopeHeaders.push([key, value]);
      }
    }
    return scopeHeaders;
  },
};

upstreamRegistry.register(customUpstreamRegistration);

export {
  assertCustomUpstreamRecord,
  CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
  validateCustomManualModels,
  type CustomAuthStyle,
  type CustomIngressHeaderRule,
  type CustomModelsFetch,
  type CustomUpstreamConfig,
  type CustomUpstreamRecord,
} from './config.ts';
export { fetchCustomModels, type CustomModelsResponse, type CustomRawModel } from './fetch-models.ts';
export { projectCustomManualModels, projectCustomModels } from './models.ts';

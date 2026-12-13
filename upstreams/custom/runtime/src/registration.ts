import { assertCustomUpstreamRecord } from './config.ts';
import { CUSTOM_DEFAULT_OPTIONS } from './defaults.ts';
import { fetchCustomModels } from './fetch-models.ts';
import { projectCustomManualModels, projectCustomModels } from './models.ts';
import { customOpenAIResponsesSessionPolicy, customPipelines } from './pipelines/index.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';

const sameEndpoints = (left: object, right: object): boolean => {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every(key => Object.hasOwn(right, key));
};

export const customUpstreamRegistration: UpstreamRegistration = {
  kind: 'custom',
  defaultOptions: CUSTOM_DEFAULT_OPTIONS,
  catalogMode: 'hybrid',
  requiresNetworkForModels: record => {
    const cfg = record.config as { modelsFetch?: { enabled?: boolean } } | null | undefined;
    return cfg?.modelsFetch?.enabled !== false;
  },
  sameRemoteConnection: (previous, next) => {
    const prevCfg = assertCustomUpstreamRecord(previous).config;
    const nextCfg = assertCustomUpstreamRecord(next).config;
    return prevCfg.baseUrl === nextCfg.baseUrl
      && prevCfg.apiKey === nextCfg.apiKey
      && sameEndpoints(prevCfg.endpoints, nextCfg.endpoints)
      && prevCfg.modelsFetch.enabled === nextCfg.modelsFetch.enabled
      && prevCfg.modelsFetch.authStyle === nextCfg.modelsFetch.authStyle
      && prevCfg.modelsFetch.endpoint === nextCfg.modelsFetch.endpoint;
  },
  pipelines: customPipelines,
  openaiResponsesSessionPolicy: customOpenAIResponsesSessionPolicy,
  getModels: async (record, { fetcher, manualModels = [] }) => {
    const { config } = assertCustomUpstreamRecord(record);
    if (!config.modelsFetch.enabled) return projectCustomModels(record, manualModels);
    const response = await fetchCustomModels(config, fetcher);
    return projectCustomModels(record, manualModels, response);
  },
  projectManualModels: projectCustomManualModels,
};

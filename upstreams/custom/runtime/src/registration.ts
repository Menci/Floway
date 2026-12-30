import { assertCustomUpstreamRecord } from './config.ts';
import { CUSTOM_DEFAULT_OPTIONS } from './defaults.ts';
import { fetchCustomModels } from './fetch-models.ts';
import {
  projectCustomManualModels,
  projectCustomModels,
  projectCustomModelsWithMetadataProviders,
  resolveConfiguredMetadataProviders,
} from './models.ts';
import { customPipelines } from './pipelines/index.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';
import { isValidCustomModelMetadataProviderId } from '@floway-dev/upstream-custom-shared';
import { CLAUDE_CODE_CLIENT_PROFILE_OPTIONS } from '@floway-dev/upstream-shared';

const sameEndpoints = (left: object, right: object): boolean => {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every(key => Object.hasOwn(right, key));
};

const sameStringList = (
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean => {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
};

export const customUpstreamRegistration: UpstreamRegistration = {
  kind: 'custom',
  defaultOptions: CUSTOM_DEFAULT_OPTIONS,
  optionDefaultsForRecord: record => (record.config as { clientProfile?: unknown } | null)?.clientProfile === 'claude-code'
    ? { ...CUSTOM_DEFAULT_OPTIONS, ...CLAUDE_CODE_CLIENT_PROFILE_OPTIONS }
    : CUSTOM_DEFAULT_OPTIONS,
  catalogMode: 'hybrid',
  requiresNetworkForModels: record => {
    const cfg = record.config as { modelsFetch?: { enabled?: boolean } } | null | undefined;
    return cfg?.modelsFetch?.enabled !== false;
  },
  modelRefreshPluginRequirements: record => {
    const cfg = record.config as {
      modelsFetch?: { enabled?: boolean };
      metadataProviders?: unknown;
    } | null | undefined;
    if (cfg?.modelsFetch?.enabled === false || !Array.isArray(cfg?.metadataProviders)) {
      return undefined;
    }
    const ids = cfg.metadataProviders.filter(isValidCustomModelMetadataProviderId);
    return ids.length > 0 ? { customModelMetadata: ids } : undefined;
  },
  sameRemoteConnection: (previous, next) => {
    const prevCfg = assertCustomUpstreamRecord(previous).config;
    const nextCfg = assertCustomUpstreamRecord(next).config;
    return prevCfg.baseUrl === nextCfg.baseUrl
      && prevCfg.apiKey === nextCfg.apiKey
      && sameEndpoints(prevCfg.endpoints, nextCfg.endpoints)
      && prevCfg.modelsFetch.enabled === nextCfg.modelsFetch.enabled
      && prevCfg.modelsFetch.authStyle === nextCfg.modelsFetch.authStyle
      && prevCfg.modelsFetch.endpoint === nextCfg.modelsFetch.endpoint
      && sameStringList(prevCfg.metadataProviders, nextCfg.metadataProviders);
  },
  pipelines: customPipelines,
  getModels: async (record, { fetcher, manualModels = [], signal }) => {
    const { config } = assertCustomUpstreamRecord(record);
    if (!config.modelsFetch.enabled) return projectCustomModels(record, manualModels);
    if (config.metadataProviders === undefined) {
      const response = await fetchCustomModels(config, fetcher);
      return projectCustomModels(record, manualModels, response);
    }
    const resolvedProviders = resolveConfiguredMetadataProviders(config.metadataProviders);
    const captureRawItems = resolvedProviders.some(p => p.provider.parseRawModel !== undefined);
    const response = await fetchCustomModels(config, fetcher, { captureRawItems });
    return await projectCustomModelsWithMetadataProviders(
      record,
      config,
      resolvedProviders,
      manualModels,
      response,
      signal,
    );
  },
  projectManualModels: projectCustomManualModels,
};

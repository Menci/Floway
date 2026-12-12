import { z } from 'zod';

import type { UpstreamModelConfig } from '@floway-dev/upstream';
import {
  assertAzureUpstreamRecord,
  azureUpstreamRegistration,
  validateAzureManualModels,
  type AzureUpstreamConfig as StoredAzureUpstreamConfig,
} from '@floway-dev/upstream-azure';
import {
  cloneValue,
  defineUpstreamControlPlanePlugin,
  hasSecret,
  statelessUpstream,
  upstreamModelSchema,
  type DashboardUpstreamRecordBase,
} from '@floway-dev/upstream-control-plane';

export type AzureUpstreamConfig = Omit<StoredAzureUpstreamConfig, 'apiKey'> & {
  apiKey?: string;
  apiKeySet?: boolean;
};

export type AzureDashboardUpstreamRecord = DashboardUpstreamRecordBase & {
  kind: 'azure';
  config: AzureUpstreamConfig;
  manual_models: UpstreamModelConfig[];
  state: null;
};

export const azureConfigSchema = z.object({
  endpoint: z.string().min(1),
  apiKey: z.string().exactOptional(),
});

export const azureManualModelsSchema = z.array(upstreamModelSchema)
  .min(1, 'manual_models must be a non-empty array')
  .refine(models => models.every(model => model.kind !== 'rerank'), {
    message: 'rerank models require a custom upstream',
  });

export const azureControlPlanePlugin = defineUpstreamControlPlanePlugin<AzureDashboardUpstreamRecord>()({
  kind: 'azure',
  runtime: azureUpstreamRegistration,
  createBodyFields: {
    config: azureConfigSchema,
    manual_models: azureManualModelsSchema,
  },
  normalizeConfig: record => assertAzureUpstreamRecord(record).config,
  validateManualModels: validateAzureManualModels,
  serializeRedacted: (base, upstream, manualModels) => {
    const { config } = assertAzureUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'azure' as const,
      config: { endpoint: config.endpoint, apiKeySet: hasSecret(config.apiKey) },
      manual_models: cloneValue([...manualModels]),
      state: statelessUpstream(upstream),
    };
  },
  serializeFull: (base, upstream, manualModels) => {
    const { config } = assertAzureUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'azure' as const,
      config: cloneValue(config),
      manual_models: cloneValue([...manualModels]),
      state: statelessUpstream(upstream),
    };
  },
  serializeBlueprint: base => ({
    ...base,
    kind: 'azure' as const,
    config: { endpoint: '', apiKey: '' } satisfies StoredAzureUpstreamConfig,
    manual_models: [] as UpstreamModelConfig[],
    state: null,
  }),
});

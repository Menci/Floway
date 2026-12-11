import { azureEndpointField } from './endpoint.ts';
import { type UpstreamModelConfig, type UpstreamRecord, type UpstreamSnapshot, isRecord, modelsField, nonEmptyStringField } from '@floway-dev/upstream';

export interface AzureUpstreamConfig {
  endpoint: string;
  apiKey: string;
}

export type AzureUpstreamRecord = UpstreamRecord & {
  kind: 'azure';
  config: AzureUpstreamConfig;
};

export const validateAzureManualModels = (value: unknown): UpstreamModelConfig[] => {
  const models = modelsField(value, 'azure');
  if (models.length === 0) throw new Error('Malformed azure upstream config: models must be a non-empty array');
  if (models.some(model => model.kind === 'rerank')) {
    throw new Error('Malformed azure upstream config: rerank models require a custom upstream');
  }
  // Foundry serves decision models over System One, a fixed dialect, so an
  // operator-supplied target could only contradict the provider.
  if (models.some(model => model.kind === 'decision' && model.decisionTarget !== undefined)) {
    throw new Error('Malformed azure upstream config: decision target is not configurable on this upstream');
  }
  return models;
};

export const parseAzureUpstreamConfig = (config: unknown): AzureUpstreamConfig => {
  if (!isRecord(config)) throw new Error('Malformed azure upstream config: config must be an object');
  return {
    endpoint: azureEndpointField(config.endpoint, 'azure upstream config: endpoint'),
    apiKey: nonEmptyStringField(config.apiKey, 'azure upstream config: apiKey'),
  };
};

export const assertAzureUpstreamRecord = (record: UpstreamRecord): AzureUpstreamRecord => {
  if (record.kind !== 'azure') throw new Error(`Expected azure upstream record, got ${record.kind}`);

  return {
    ...record,
    kind: 'azure',
    config: parseAzureUpstreamConfig(record.config),
  };
};

export const parseAzureConfigFromSnapshot = (upstream: UpstreamSnapshot): AzureUpstreamConfig => {
  if (upstream.kind !== 'azure') {
    throw new Error(`Expected azure upstream record, got ${upstream.kind}`);
  }
  return parseAzureUpstreamConfig(upstream.config);
};

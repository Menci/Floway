import { expect, test } from 'vitest';

import { assertAzureUpstreamRecord, readAzureUpstreamConfig, validateAzureManualModels } from '../src/config.ts';
import { toUpstreamSnapshot, type UpstreamRecord } from '@floway-dev/upstream';

const baseRecord: UpstreamRecord = {
  id: 'up_azure',
  kind: 'azure',
  name: 'Azure Resource',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-05-21T00:00:00.000Z',
  updatedAt: '2026-05-21T00:00:00.000Z',
  config: {
    endpoint: 'https://example.openai.azure.com/',
    apiKey: 'az-key',
  },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

test('assertAzureUpstreamRecord validates Azure opaque config strictly', () => {
  expect(assertAzureUpstreamRecord(baseRecord).config).toEqual({
    endpoint: 'https://example.openai.azure.com',
    apiKey: 'az-key',
  });

  expect(readAzureUpstreamConfig(toUpstreamSnapshot(baseRecord))).toEqual({
    endpoint: 'https://example.openai.azure.com',
    apiKey: 'az-key',
  });

  expect(() => assertAzureUpstreamRecord({ ...baseRecord, kind: 'custom' })).toThrow(Error);

  expect(() => assertAzureUpstreamRecord({
    ...baseRecord,
    config: { endpoint: 'https://example.openai.azure.com?tenant=a', apiKey: 'az-key' },
  })).toThrow(Error);

  expect(() => assertAzureUpstreamRecord({
    ...baseRecord,
    config: { endpoint: 'https://example.inference.ai.azure.com/openai/v1', apiKey: 'az-key' },
  })).toThrow(Error);

  expect(() => assertAzureUpstreamRecord({
    ...baseRecord,
    config: { endpoint: 'https://example.openai.azure.com/openai', apiKey: 'az-key' },
  })).toThrow(Error);

  expect(() => assertAzureUpstreamRecord({
    ...baseRecord,
    config: { endpoint: 'https://example.openai.azure.com', apiKey: '' },
  })).toThrow(Error);
});

test('validateAzureManualModels enforces non-empty list, rejects rerank, and forbids decisionTarget', () => {
  expect(() => validateAzureManualModels([])).toThrow('models must be a non-empty array');

  expect(() => validateAzureManualModels([{
    upstreamModelId: 'reranker',
    kind: 'rerank',
    endpoints: { rerank: {} },
    rerankTarget: { protocol: 'cohere-v2' },
  }])).toThrow('rerank models require a custom upstream');

  expect(() => validateAzureManualModels([{
    upstreamModelId: 'decision-1',
    kind: 'decision',
    endpoints: { decision: {} },
    decisionTarget: { protocol: 'typesafe-systemone' },
  }])).toThrow('decision target is not configurable on this upstream');

  expect(validateAzureManualModels([{
    upstreamModelId: 'decision-1',
    kind: 'decision',
    endpoints: { decision: {} },
  }])).toHaveLength(1);
});

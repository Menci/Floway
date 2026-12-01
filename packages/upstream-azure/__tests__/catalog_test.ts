import { expect, test } from 'vitest';

import { azurePlugin, azureUpstreamModule } from '../src/index.ts';
import { azurePipelines } from '../src/pipelines/index.ts';
import type { Fetcher } from '@floway-dev/http';
import type { UpstreamRecord } from '@floway-dev/upstream';

const record: UpstreamRecord = {
  id: 'up_azure',
  kind: 'azure',
  name: 'Azure Resource',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-05-21T00:00:00.000Z',
  updatedAt: '2026-05-21T00:00:00.000Z',
  state: null,
  flagOverrides: { 'vendor-kimi': true },
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: { endpoint: 'https://example.openai.azure.com', apiKey: 'azure-key' },
};

const fetcher: Fetcher = async () => {
  throw new Error('Azure catalog must use configured deployments');
};

test('azurePlugin and azureUpstreamModule export sealed kind, defaultFlags, and exact 11 pipelines', () => {
  expect(azureUpstreamModule).toBe(azurePlugin);
  expect(azurePlugin.kind).toBe('azure');
  expect(Object.isFrozen(azurePlugin)).toBe(true);
  expect(azurePlugin.pipelines).toBe(azurePipelines);
  expect(Object.isFrozen(azurePipelines)).toBe(true);
  expect(Object.keys(azurePipelines).sort()).toEqual([
    'anthropicMessages',
    'anthropicMessagesCountTokens',
    'decision',
    'openaiAudioTranscriptions',
    'openaiChatCompletions',
    'openaiCompletions',
    'openaiEmbeddings',
    'openaiImagesEdits',
    'openaiImagesGenerations',
    'openaiResponses',
    'openaiResponsesCompact',
  ]);
  expect(Object.values(azurePipelines).every(Object.isFrozen)).toBe(true);
});

test('azurePlugin.getModels projects manual models with aliases, capabilities, decision target, and effective flags', async () => {
  const [publicModel, fallbackModel, decisionModel] = await azurePlugin.getModels(record, fetcher, [
    {
      upstreamModelId: 'gpt-prod',
      publicModelId: 'gpt-public',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {}, openaiResponses: {}, openaiEmbeddings: {} },
      display_name: 'GPT Public',
      limits: { max_context_window_tokens: 128000 },
    },
    {
      upstreamModelId: 'gpt-small',
      publicModelId: ' ',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
    },
    {
      upstreamModelId: 'decision-prod',
      kind: 'decision',
      endpoints: { decision: {} },
    },
  ]);

  expect(publicModel).toMatchObject({
    id: 'gpt-public',
    upstreamModelId: 'gpt-prod',
    display_name: 'GPT Public',
    endpoints: { openaiChatCompletions: {}, openaiResponses: {}, openaiEmbeddings: {} },
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
    limits: { max_context_window_tokens: 128000 },
  });
  expect(publicModel?.enabledFlags.has('vendor-kimi')).toBe(true);

  expect(fallbackModel).toMatchObject({
    id: 'gpt-small',
    upstreamModelId: 'gpt-small',
    endpoints: { openaiChatCompletions: {} },
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
  });
  expect(fallbackModel).not.toHaveProperty('display_name');

  expect(decisionModel).toMatchObject({
    id: 'decision-prod',
    upstreamModelId: 'decision-prod',
    kind: 'decision',
    decisionTarget: { protocol: 'typesafe-systemone' },
  });

  await expect(azurePlugin.getModels(record, fetcher)).resolves.toEqual([]);
});

test('azurePlugin.runScheduledTask validates the Azure record strictly', async () => {
  const options = { fetcher: async () => fetcher };
  await expect(azurePlugin.runScheduledTask(record, options)).resolves.toBeUndefined();
  await expect(azurePlugin.runScheduledTask({ ...record, kind: 'custom' }, options)).rejects.toThrow(
    'Expected azure upstream record, got custom',
  );
  await expect(azurePlugin.runScheduledTask({ ...record, config: { endpoint: 'https://bad.test', apiKey: 'k' } }, options))
    .rejects.toThrow('Malformed azure upstream config: endpoint');
});

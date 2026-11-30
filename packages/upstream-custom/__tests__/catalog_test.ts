import { expect, test } from 'vitest';

import { baseRecord } from './fixtures.ts';
import { customPlugin, customUpstreamModule } from '../src/index.ts';
import type { ModelPricing } from '@floway-dev/protocols/common';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import { directFetcher, type UpstreamModelConfig } from '@floway-dev/upstream';

test('customPlugin exposes the custom UpstreamPlugin and UpstreamModule contract', async () => {
  expect(customPlugin.kind).toBe('custom');
  expect(customUpstreamModule).toBe(customPlugin);
  expect(Object.keys(customPlugin.pipelines).sort()).toEqual([
    'alphaSearch',
    'anthropicMessages',
    'anthropicMessagesCountTokens',
    'decision',
    'geminiGenerateContent',
    'geminiGenerateContentCountTokens',
    'openaiAudioTranscriptions',
    'openaiChatCompletions',
    'openaiCompletions',
    'openaiEmbeddings',
    'openaiImagesEdits',
    'openaiImagesGenerations',
    'openaiResponses',
    'openaiResponsesCompact',
    'rerank',
  ]);
  const scheduled = { fetcher: async () => directFetcher };
  await expect(customPlugin.runScheduledTask(baseRecord(), scheduled)).resolves.toBeUndefined();
  await expect(
    customPlugin.runScheduledTask({ ...baseRecord(), kind: 'azure' }, scheduled),
  ).rejects.toThrow('Expected custom upstream record');
});

test('getModels returns only manual models and never fetches when modelsFetch is disabled', async () => {
  const manualModels: UpstreamModelConfig[] = [
    {
      upstreamModelId: 'manual-only',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
      display_name: 'Manual Only',
      chat: { image_detail_original: true },
    },
  ];
  const record = baseRecord({ modelsFetch: { enabled: false, authStyle: 'bearer' } });

  let fetchCalls = 0;
  await withMockedFetch(
    () => {
      fetchCalls++;
      return jsonResponse({ object: 'list', data: [{ id: 'should-not-appear' }] });
    },
    async () => {
      const models = await customPlugin.getModels(record, directFetcher, manualModels);
      expect(models).toHaveLength(1);
      expect(models[0]?.id).toBe('manual-only');
      expect(models[0]?.upstreamModelId).toBe('manual-only');
      expect(models[0]?.opaqueBlobCompatibilityScope).toEqual({ bindToUpstream: true });
      expect(models[0]?.chat).toEqual({ image_detail_original: true });
    },
  );
  expect(fetchCalls).toBe(0);
});

test('manual models override matching auto-fetched models and stay unpriced when pricing is omitted', async () => {
  const manualPricing: ModelPricing = { entries: [{ rates: { input_tokens: '1', output_tokens: '2' } }] };
  const autoPricing: ModelPricing = { entries: [{ rates: { input_tokens: '99', output_tokens: '99' } }] };
  const manualModels: UpstreamModelConfig[] = [
    {
      upstreamModelId: 'priced-manual',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
      display_name: 'Manual Override',
      pricing: manualPricing,
    },
    {
      upstreamModelId: 'unpriced-manual',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
    },
  ];

  await withMockedFetch(
    () => jsonResponse({
      object: 'list',
      data: [
        { id: 'priced-manual', display_name: 'Auto Version', pricing: autoPricing },
        { id: 'unpriced-manual', pricing: autoPricing },
        { id: 'auto-only' },
        { id: 'auto-reranker', kind: 'rerank' },
        { id: 'auto-decider', kind: 'decision' },
      ],
    }),
    async () => {
      const models = await customPlugin.getModels(baseRecord(), directFetcher, manualModels);
      expect(models.map(m => m.id)).toEqual(['priced-manual', 'unpriced-manual', 'auto-only']);
      expect(models[0]?.display_name).toBe('Manual Override');
      expect(models[0]?.pricing).toEqual(manualPricing);
      expect(models[1]?.pricing).toBeUndefined();
    },
  );
});

test('Gemini catalog parsing filters non-generateContent models and preserves baseUrl query across pages', async () => {
  const record = baseRecord({
    baseUrl: 'https://generativelanguage.googleapis.com/proxy?api-version=1',
    apiKey: 'AIza-test',
    endpoints: { geminiGenerateContent: {} },
    modelsFetch: { enabled: true, authStyle: 'x-goog-api-key', endpoint: '/v1beta/models' },
  });
  const seen: { url: string; apiKey: string | null; auth: string | null }[] = [];

  await withMockedFetch(
    request => {
      seen.push({
        url: request.url,
        apiKey: request.headers.get('x-goog-api-key'),
        auth: request.headers.get('authorization'),
      });
      return new URL(request.url).searchParams.get('pageToken') === null
        ? jsonResponse({
            models: [
              {
                name: 'models/gemini-3-flash',
                displayName: 'Gemini 3 Flash',
                inputTokenLimit: 1048576,
                outputTokenLimit: 65536,
                supportedGenerationMethods: ['generateContent', 'countTokens'],
              },
              { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            ],
            nextPageToken: 'page-2',
          })
        : jsonResponse({ models: [{ name: 'models/gemini-3-pro' }] });
    },
    async () => {
      const models = await customPlugin.getModels(record, directFetcher);
      expect(models.map(model => model.id)).toEqual(['gemini-3-flash', 'gemini-3-pro']);
      expect(models[0]?.display_name).toBe('Gemini 3 Flash');
      expect(models[0]?.limits).toEqual({
        max_prompt_tokens: 1048576,
        max_context_window_tokens: 1048576,
        max_output_tokens: 65536,
      });
      expect(models[0]?.endpoints).toEqual({ geminiGenerateContent: {} });
    },
  );

  expect(seen).toEqual([
    {
      url: 'https://generativelanguage.googleapis.com/proxy/v1beta/models?api-version=1',
      apiKey: 'AIza-test',
      auth: null,
    },
    {
      url: 'https://generativelanguage.googleapis.com/proxy/v1beta/models?api-version=1&pageToken=page-2',
      apiKey: 'AIza-test',
      auth: null,
    },
  ]);
});

test('catalog fetch respects modelsFetch.authStyle independently and omits auth when apiKey is empty', async () => {
  const anthropicRecord = baseRecord({
    endpoints: { openaiChatCompletions: {} },
    modelsFetch: { enabled: true, authStyle: 'x-api-key' },
  });
  const anonymousRecord = baseRecord({
    apiKey: '',
    modelsFetch: { enabled: true, authStyle: 'x-api-key' },
  });
  const observed: { auth: string | null; xApiKey: string | null; version: string | null }[] = [];

  await withMockedFetch(
    request => {
      observed.push({
        auth: request.headers.get('authorization'),
        xApiKey: request.headers.get('x-api-key'),
        version: request.headers.get('anthropic-version'),
      });
      return jsonResponse({ data: [] });
    },
    async () => {
      await customPlugin.getModels(anthropicRecord, directFetcher);
      await customPlugin.getModels(anonymousRecord, directFetcher);
    },
  );

  expect(observed).toEqual([
    { auth: null, xApiKey: 'sk-test', version: '2023-06-01' },
    { auth: null, xApiKey: null, version: null },
  ]);
});

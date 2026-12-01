import { test } from 'vitest';

import { assertAzureUpstreamRecord, azureUpstreamPlugin } from '../src/index.ts';
import { azureAnthropicHeaders, azureOpenAiHeaders } from '../src/pipelines/index.ts';
import { getHeader } from '@floway-dev/http';
import { asEntry } from '@floway-dev/pipeline';
import {
  assertEquals,
  assertThrows,
  createTestHostScope,
  jsonResponse,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import { directFetcher, toUpstreamSnapshot, type UpstreamRecord } from '@floway-dev/upstream';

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

test('audio transcription selects the deployment on every admitted endpoint shape and omits model from multipart body', async () => {
  const endpoints = [
    ['https://example.openai.azure.com/', 'https://example.openai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
    ['https://example.openai.azure.com/openai/v1/', 'https://example.openai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
    ['https://example.services.ai.azure.com/', 'https://example.services.ai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
    ['https://example.services.ai.azure.com/api/projects/prod/', 'https://example.services.ai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
  ] as const;

  const entry = asEntry(azureUpstreamPlugin.pipelines.openaiAudioTranscriptions!);

  for (const [endpoint, expected] of endpoints) {
    const record: UpstreamRecord = {
      ...baseRecord,
      config: { ...(baseRecord.config as Record<string, unknown>), endpoint },
    };
    let seenUrl = '';
    let seenForm: FormData | undefined;
    await withMockedFetch(
      async request => {
        seenUrl = request.url;
        seenForm = await request.formData();
        return jsonResponse({ text: 'ok' });
      },
      async () => {
        const { host, errors, settle } = createTestHostScope();
        const call = host.run(
          entry,
          {
            'http.headers': [['x-client-header', 'must-drop']],
            upstream: toUpstreamSnapshot(record),
            model: stubUpstreamModel({ upstreamModelId: 'transcribe deployment' }),
            payload: {
              entries: [
                { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new Uint8Array([1, 2, 3]) } },
                { name: 'model', value: 'public-model' },
              ],
            },
          },
          { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
        );
        await call;
        host.discard(call);
        host.close();
        await settle();
        assertEquals(errors, []);
      },
    );
    assertEquals(seenUrl, expected);
    assertEquals(seenForm?.get('model'), null);
  }
});

test('Foundry project endpoints split OpenAI v1 vs Anthropic surfaces and wrap API keys as Secret', async () => {
  const record: UpstreamRecord = {
    ...baseRecord,
    config: {
      endpoint: 'https://example.services.ai.azure.com/api/projects/prod/openai/v1',
      apiKey: 'az-key',
    },
  };
  const { config } = assertAzureUpstreamRecord(record);
  assertThrows(() => getHeader(azureOpenAiHeaders(config, 'application/json'), 'api-key'), TypeError);
  assertThrows(() => getHeader(azureAnthropicHeaders(config, [], 'application/json'), 'x-api-key'), TypeError);

  const seen: { url: string; apiKey: string | null; xApiKey: string | null; dropped: string | null }[] = [];
  const responsesEntry = asEntry(azureUpstreamPlugin.pipelines.openaiResponses!);
  const anthropicEntry = asEntry(azureUpstreamPlugin.pipelines.anthropicMessages!);

  await withMockedFetch(
    request => {
      seen.push({
        url: request.url,
        apiKey: request.headers.get('api-key'),
        xApiKey: request.headers.get('x-api-key'),
        dropped: request.headers.get('x-unlisted'),
      });
      return sseResponse();
    },
    async () => {
      const { host, errors, settle } = createTestHostScope();
      const c1 = host.run(
        responsesEntry,
        {
          'http.headers': [['x-unlisted', 'nope']],
          upstream: toUpstreamSnapshot(record),
          model: stubUpstreamModel({ upstreamModelId: 'deepseek-prod' }),
          payload: { model: 'deepseek-prod', input: [] },
        },
        { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
      );
      await c1;
      host.abort(c1).discard();

      const c2 = host.run(
        anthropicEntry,
        {
          'http.headers': [['x-unlisted', 'nope']],
          upstream: toUpstreamSnapshot(record),
          model: stubUpstreamModel({ upstreamModelId: 'claude-prod' }),
          payload: {
            body: { model: 'claude-prod', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
            anthropicBeta: [],
          },
        },
        { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
      );
      await c2;
      host.abort(c2).discard();
      host.close();
      await settle();
      assertEquals(errors, []);
    },
  );

  assertEquals(seen, [
    {
      url: 'https://example.services.ai.azure.com/api/projects/prod/openai/v1/responses',
      apiKey: 'az-key',
      xApiKey: null,
      dropped: null,
    },
    {
      url: 'https://example.services.ai.azure.com/anthropic/v1/messages',
      apiKey: null,
      xApiKey: 'az-key',
      dropped: null,
    },
  ]);
});

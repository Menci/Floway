import { test } from 'vitest';

import { assertAzureUpstreamRecord } from '../src/config.ts';
import { azureUpstreamPlugin } from '../src/index.ts';
import { azureAnthropicHeaders, azureOpenAiHeaders } from '../src/pipelines/index.ts';
import { getHeader } from '@floway-dev/http';
import { asEntry } from '@floway-dev/pipeline';
import {
  assertEquals,
  assertExists,
  assertThrows,
  collectManagedStream,
  createTestHostScope,
  jsonResponse,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamRecord,
} from '@floway-dev/upstream';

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

const mountUpstreamEntry = <Op extends UpstreamOperation>(op: Op, pipeline: UpstreamPipeline<Op>) => {
  const space = upstreamOperationFacts<Op>();
  const dispatch = space.defineStage({
    name: `test-mount:${op}`,
    request: { needs: upstreamEntrySlots<Op>() },
    into: { upstream: { response: { needs: upstreamExitSlots<Op>() } } },
    execute: async (facts, scope) => await scope.into.upstream(facts),
  });
  return asEntry(space.compose(`test-entry:${op}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [],
    ending: dispatch,
    targets: { upstream: pipeline },
  }));
};

const runAzureOp = async <Op extends UpstreamOperation>(
  op: Op,
  record: UpstreamRecord,
  upstreamModelId: string,
  payload: UpstreamPayload<Op>,
) => {
  const pipeline = azureUpstreamPlugin.pipelines[op];
  assertExists(pipeline);
  const entry = mountUpstreamEntry(op, pipeline);
  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    'http.headers': [],
    upstream: toUpstreamSnapshot(record),
    model: stubUpstreamModel({ id: upstreamModelId, upstreamModelId }),
    payload,
  }, {
    services: stubUpstreamServices({ fetcher: async () => directFetcher }),
  });
  const result = await call;
  if (result.outcome.kind === 'stream') {
    await collectManagedStream(host, result.outcome.stream);
  }
  host.abort(call).discard();
  host.close();
  await settle();
  return result;
};

test('audio transcription selects the deployment on every admitted endpoint shape and omits model from multipart', async () => {
  const endpoints = [
    ['https://example.openai.azure.com/', 'https://example.openai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
    ['https://example.openai.azure.com/openai/v1/', 'https://example.openai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
    ['https://example.services.ai.azure.com/', 'https://example.services.ai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
    ['https://example.services.ai.azure.com/api/projects/prod/', 'https://example.services.ai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
  ] as const;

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
        await runAzureOp('openaiAudioTranscriptions', record, 'transcribe deployment', {
          entries: [
            { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new Uint8Array([1, 2, 3]) } },
            { name: 'model', value: 'ignored-public-id' },
          ],
        });
      },
    );
    assertEquals(seenUrl, expected);
    assertEquals(seenForm?.get('model'), null);
  }
});

test('Foundry project endpoints split OpenAI v1 vs Anthropic surfaces', async () => {
  const record: UpstreamRecord = {
    ...baseRecord,
    config: {
      endpoint: 'https://example.services.ai.azure.com/api/projects/prod/openai/v1',
      apiKey: 'az-key',
    },
  };
  const seen: string[] = [];

  await withMockedFetch(
    request => {
      seen.push(request.url);
      return sseResponse();
    },
    async () => {
      await runAzureOp('openaiResponses', record, 'deepseek-prod', { model: 'deepseek-prod', input: [] });
      await runAzureOp('anthropicMessages', record, 'claude-prod', {
        body: { model: 'claude-prod', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
    },
  );

  assertEquals(seen, [
    'https://example.services.ai.azure.com/api/projects/prod/openai/v1/responses',
    'https://example.services.ai.azure.com/anthropic/v1/messages',
  ]);
});

test('Azure auth headers carry Secret<string>', () => {
  const { config } = assertAzureUpstreamRecord(baseRecord);
  const openAiHeaders = azureOpenAiHeaders(config, 'application/json');
  const apiKeyEntry = openAiHeaders.find(([name]) => name === 'api-key');
  assertExists(apiKeyEntry);
  assertEquals(typeof apiKeyEntry[1], 'object');
  assertEquals(String(apiKeyEntry[1]), '[secret]');
  assertThrows(() => getHeader(openAiHeaders, 'api-key'), TypeError);

  const anthropicHeaders = azureAnthropicHeaders(config, ['context-1m'], 'application/json');
  const xApiKeyEntry = anthropicHeaders.find(([name]) => name === 'x-api-key');
  assertExists(xApiKeyEntry);
  assertEquals(typeof xApiKeyEntry[1], 'object');
  assertEquals(String(xApiKeyEntry[1]), '[secret]');
  assertThrows(() => getHeader(anthropicHeaders, 'x-api-key'), TypeError);
  assertEquals(getHeader(anthropicHeaders, 'anthropic-beta'), 'context-1m');
});

import { test } from 'vitest';

import { azureUpstreamPlugin } from '../src/index.ts';
import { createFillEmptyNamespaceDescriptionsStage } from '../src/pipelines/common/stages/fill-empty-namespace-descriptions.ts';
import { getHeader, type HttpTransportResult } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  assertEquals,
  assertExists,
  createTestHostScope,
  jsonResponse,
  PIPELINE_CANARY_KEY,
  sseResponse,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  upstreamOperationFacts,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const defaultAzureModels: UpstreamModelConfig[] = [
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
];

const azureRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => {
  const config = {
    endpoint: 'https://example.openai.azure.com',
    apiKey: 'az-key',
  };
  const { config: overrideConfig, ...rest } = overrides;

  return {
    id: 'up_azure',
    kind: 'azure',
    name: 'Azure Resource',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-05-21T00:00:00.000Z',
    updatedAt: '2026-05-21T00:00:00.000Z',
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    ...rest,
    config: overrideConfig ?? config,
  };
};

const runAzureOp = async <Op extends UpstreamOperation>(
  op: Op,
  record: UpstreamRecord,
  model: UpstreamModel,
  payload: UpstreamPayload<Op>,
) => {
  const entry = asEntry(azureUpstreamPlugin.pipelines[op]!);
  const { host, errors, settle } = createTestHostScope();
  const call = host.run(
    entry,
    { 'http.headers': [], upstream: toUpstreamSnapshot(record), model, payload },
    { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
  );
  const result = await call;
  host.abort(call).discard();
  host.close();
  await settle();
  assertEquals(errors, []);
  return result;
};

test('azureUpstreamPlugin.getModels projects configured models into upstream models', async () => {
  const models = await azureUpstreamPlugin.getModels(
    azureRecord({ flagOverrides: { 'vendor-qwen': true } }),
    { fetcher: directFetcher, repo: stubUpstreamRuntimeRepo(), manualModels: defaultAzureModels },
  );

  assertEquals(models[0]?.enabledFlags.includes('vendor-qwen'), true);
  assertEquals(
    models.map(model => ({ id: model.id, displayName: model.display_name, endpoints: model.endpoints, upstreamData: model.upstreamData })),
    [
      {
        id: 'gpt-public',
        displayName: 'GPT Public',
        endpoints: { openaiChatCompletions: {}, openaiResponses: {}, openaiEmbeddings: {} },
        upstreamData: { upstreamModelId: 'gpt-prod' },
      },
      {
        id: 'gpt-small',
        displayName: undefined,
        endpoints: { openaiChatCompletions: {} },
        upstreamData: { upstreamModelId: 'gpt-small' },
      },
    ],
  );
  assertEquals(models.map(model => model.opaqueBlobCompatibilityScope), [
    { bindToUpstream: true },
    { bindToUpstream: true },
  ]);
  assertEquals(models[0]?.limits.max_context_window_tokens, 128000);
});

test('azureUpstreamPlugin sends upstream model ids, fills empty namespace descriptions, and preserves canary keys', async () => {
  const record = azureRecord();
  const [upstreamModel] = await azureUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: defaultAzureModels,
  });
  assertExists(upstreamModel);
  const seen: { url: string; body: Record<string, unknown> }[] = [];

  await withMockedFetch(
    async request => {
      seen.push({
        url: request.url,
        body: (await request.json()) as Record<string, unknown>,
      });
      if (new URL(request.url).pathname.endsWith('/embeddings')) {
        return jsonResponse({ object: 'list', data: [] });
      }
      return sseResponse();
    },
    async () => {
      const chat = await runAzureOp('openaiChatCompletions', record, upstreamModel, {
        model: 'gpt-public',
        messages: [{ role: 'user', content: 'hello' }],
      });
      const responses = await runAzureOp('openaiResponses', record, upstreamModel, {
        model: 'gpt-public',
        tools: [{
          type: 'namespace',
          name: 'top_ns',
          description: '',
          tools: [],
        }],
        input: [{
          type: 'additional_tools',
          role: 'developer',
          tools: [{
            type: 'namespace',
            name: 'functions',
            description: '',
            tools: [{ type: 'function', name: 'lookup', description: 'Look up a record.', parameters: { type: 'object', properties: {} } }],
          }],
        }],
      });
      const embeddings = await runAzureOp('openaiEmbeddings', record, upstreamModel, {
        model: 'gpt-public',
        input: 'hello',
      });

      assertEquals(chat.outcome.kind, 'stream');
      assertEquals(responses.outcome.kind, 'stream');
      assertEquals(embeddings.outcome.kind, 'result');
      assertEquals(Object.hasOwn(chat, 'usageModelKey'), false);
      assertEquals(Object.hasOwn(responses, 'usageModelKey'), false);
      assertEquals(Object.hasOwn(embeddings, 'usageModelKey'), false);
    },
  );

  assertEquals(
    seen.map(item => item.url),
    [
      'https://example.openai.azure.com/openai/v1/chat/completions',
      'https://example.openai.azure.com/openai/v1/responses',
      'https://example.openai.azure.com/openai/v1/embeddings',
    ],
  );
  assertEquals(seen.map(item => item.body.model), ['gpt-prod', 'gpt-prod', 'gpt-prod']);
  const responsesBody = seen[1]!.body as {
    tools: { description: string }[];
    input: { tools: { description: string }[] }[];
  };
  assertEquals(responsesBody.tools[0]?.description, 'Tools in the top_ns namespace.');
  assertEquals(responsesBody.input[0]?.tools[0]?.description, 'Tools in the functions namespace.');

  // Verify createFillEmptyNamespaceDescriptionsStage preserves canary keys.
  const canarySpace = withCanarySpace(upstreamOperationFacts<'openaiResponses'>());
  let seenPayload: CanonicalOpenAIResponsesPayload | undefined;
  const canaryToken = 'azure-ns-canary';
  const entry = asEntry(canarySpace.compose('test:azure-ns-canary', {
    entry: { payload: required<CanonicalOpenAIResponsesPayload>() },
    exit: withCanaryExit({ 'http.result': required<HttpTransportResult>() }),
    stages: [createFillEmptyNamespaceDescriptionsStage<'openaiResponses'>()],
    ending: canarySpace.defineStage({
      name: 'inspect',
      request: { needs: { payload: required<CanonicalOpenAIResponsesPayload>() } },
      return: { provides: withCanaryExit({ 'http.result': required<HttpTransportResult>() }) },
      execute: async facts => {
        seenPayload = facts.payload;
        const httpResult: HttpTransportResult = { ok: false, error: { kind: 'transport', cause: null, message: 'probe' } };
        return withCanaryResponse({ 'http.result': httpResult }, canaryToken);
      },
    }),
  }));
  const { host, errors, settle } = createTestHostScope();
  const call = host.run(
    entry,
    {
      payload: {
        model: 'gpt-prod',
        input: [],
        tools: [
          { type: 'namespace', name: 'empty_ns', description: '', tools: [] },
          { type: 'namespace', name: 'kept_ns', description: 'Keep me', tools: [] },
        ],
      },
    },
    { services: stubUpstreamServices() },
  );
  const res = await call;
  assertEquals(res[PIPELINE_CANARY_KEY], canaryToken);
  assertEquals(seenPayload?.tools?.[0]?.type === 'namespace' ? seenPayload.tools[0].description : null, 'Tools in the empty_ns namespace.');
  assertEquals(seenPayload?.tools?.[1]?.type === 'namespace' ? seenPayload.tools[1].description : null, 'Keep me');
  host.discard(call);
  host.close();
  await settle();
  assertEquals(errors, []);
});

test('openaiResponsesCompact preserves upstream status, headers, and error body', async () => {
  const record = azureRecord();
  const [upstreamModel] = await azureUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: defaultAzureModels,
  });
  assertExists(upstreamModel);

  await withMockedFetch(
    () => new Response('{"error":"upstream rejected the request"}', {
      status: 418,
      headers: { 'content-type': 'application/json', 'x-upstream-error': 'compact' },
    }),
    async () => {
      const result = await runAzureOp('openaiResponsesCompact', record, upstreamModel, {
        model: 'gpt-public',
        input: [{ type: 'message', role: 'user', content: 'hello' }],
      });
      assertEquals(result.http?.status, 418);
      assertEquals(getHeader(result.http!.headers, 'x-upstream-error'), 'compact');
      assertEquals(result.outcome.kind, 'error');
      if (result.outcome.kind !== 'error') throw new Error('expected upstream error');
      assertEquals(result.outcome.error.source, 'upstream');
      assertEquals(result.outcome.error.status, 418);
      assertEquals(result.outcome.error.body, { error: 'upstream rejected the request' });
      assertEquals(Object.hasOwn(result, 'usageModelKey'), false);
    },
  );
});

test('openaiResponsesCompact fills empty namespace descriptions in additional_tools and tool_search_output without mutating input', async () => {
  const record = azureRecord();
  const [upstreamModel] = await azureUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: defaultAzureModels,
  });
  assertExists(upstreamModel);

  const originalPayload: UpstreamPayload<'openaiResponsesCompact'> = {
    model: 'gpt-public',
    input: [
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [
          { type: 'namespace', name: 'added_empty', description: '', tools: [] },
          { type: 'namespace', name: 'added_kept', description: 'Keep added', tools: [] },
        ],
      },
      {
        type: 'tool_search_output',
        call_id: 'call_1',
        execution: 'client',
        status: 'completed',
        tools: [
          { type: 'namespace', name: 'search_empty', description: '', tools: [] },
          { type: 'namespace', name: 'search_kept', description: 'Keep searched', tools: [] },
        ],
      },
    ],
  };

  let sentBody: Record<string, unknown> | undefined;
  await withMockedFetch(
    async request => {
      sentBody = (await request.json()) as Record<string, unknown>;
      return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
    },
    async () => {
      const result = await runAzureOp('openaiResponsesCompact', record, upstreamModel, originalPayload);
      assertEquals(result.outcome.kind, 'result');
    },
  );

  assertExists(sentBody);
  const sentInput = sentBody.input as { tools: { description: string }[] }[];
  assertEquals(sentInput[0]?.tools.map(t => t.description), ['Tools in the added_empty namespace.', 'Keep added']);
  assertEquals(sentInput[1]?.tools.map(t => t.description), ['Tools in the search_empty namespace.', 'Keep searched']);

  // Original caller payload remains unmutated.
  const firstOriginal = originalPayload.input[0];
  const secondOriginal = originalPayload.input[1];
  assertEquals(
    firstOriginal?.type === 'additional_tools' && firstOriginal.tools[0]?.type === 'namespace'
      ? firstOriginal.tools[0].description
      : null,
    '',
  );
  assertEquals(
    secondOriginal?.type === 'tool_search_output' && secondOriginal.tools[0]?.type === 'namespace'
      ? secondOriginal.tools[0].description
      : null,
    '',
  );
});

test('azureUpstreamPlugin supports native Azure Anthropic Messages models', async () => {
  const record = azureRecord({
    config: {
      endpoint: 'https://example.services.ai.azure.com/anthropic/v1',
      apiKey: 'az-key',
    },
  });
  const [upstreamModel] = await azureUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: [
      {
        upstreamModelId: 'claude-prod',
        publicModelId: 'claude-public',
        kind: 'chat',
        endpoints: { anthropicMessages: {} },
      },
    ],
  });
  assertExists(upstreamModel);
  const seen: { url: string; xApiKey: string | null; version: string | null; body: Record<string, unknown>; beta: string | null }[] = [];

  assertEquals(upstreamModel.id, 'claude-public');
  assertEquals(upstreamModel.endpoints, { anthropicMessages: {} });

  await withMockedFetch(
    async request => {
      seen.push({
        url: request.url,
        xApiKey: request.headers.get('x-api-key'),
        version: request.headers.get('anthropic-version'),
        body: (await request.json()) as Record<string, unknown>,
        beta: request.headers.get('anthropic-beta'),
      });
      return new URL(request.url).pathname.endsWith('/count_tokens') ? jsonResponse({ input_tokens: 4 }) : sseResponse();
    },
    async () => {
      const messages = await runAzureOp('anthropicMessages', record, upstreamModel, {
        body: { model: 'claude-public', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
        anthropicBeta: ['context-1m'],
      });
      const count = await runAzureOp('anthropicMessagesCountTokens', record, upstreamModel, {
        body: { model: 'claude-public', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
        anthropicBeta: ['context-1m', 'advanced-tool-use'],
      });
      assertEquals(messages.outcome.kind, 'stream');
      assertEquals(count.outcome, { kind: 'result', value: { input_tokens: 4 } });
    },
  );

  assertEquals(seen, [
    {
      url: 'https://example.services.ai.azure.com/anthropic/v1/messages',
      xApiKey: 'az-key',
      version: '2023-06-01',
      body: { max_tokens: 16, messages: [{ role: 'user', content: 'hello' }], stream: true, model: 'claude-prod' },
      beta: 'context-1m',
    },
    {
      url: 'https://example.services.ai.azure.com/anthropic/v1/messages/count_tokens',
      xApiKey: 'az-key',
      version: '2023-06-01',
      body: { max_tokens: 16, messages: [{ role: 'user', content: 'hello' }], model: 'claude-prod' },
      beta: 'context-1m,advanced-tool-use',
    },
  ]);
});

test('openaiImagesEdits posts multipart with model replaced by upstream model id and api-version=preview', async () => {
  const record = azureRecord({
    id: 'az-image',
    name: 'azure-images',
    config: {
      endpoint: 'https://example.openai.azure.com/openai/v1',
      apiKey: 'azkey',
    },
  });

  let observedUrl: string | undefined;
  let observedForm: FormData | undefined;
  await withMockedFetch(
    async request => {
      observedUrl = request.url;
      observedForm = await request.formData();
      return jsonResponse({ data: [{ b64_json: 'x' }], usage: { input_tokens: 3, output_tokens: 4 } });
    },
    async () => {
      const [model] = await azureUpstreamPlugin.getModels(record, {
        fetcher: directFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: [{
          upstreamModelId: 'gpt-image-2',
          kind: 'image',
          endpoints: { openaiImagesEdits: {} },
        }],
      });
      assertExists(model);
      const result = await runAzureOp('openaiImagesEdits', record, model, {
        parameters: { prompt: 'replace sky' },
        images: [{
          type: 'upload',
          file: { name: 'photo.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]) },
        }],
      });
      assertEquals(result.outcome.kind, 'result');
      assertEquals(result.http?.status, 200);
    },
  );
  assertEquals(observedUrl, 'https://example.openai.azure.com/openai/v1/images/edits?api-version=preview');
  assertEquals(observedForm?.get('model'), 'gpt-image-2');
  assertEquals(observedForm?.get('prompt'), 'replace sky');
});

test('decision posts to resource root and omits rerank pipeline', async () => {
  assertEquals(azureUpstreamPlugin.pipelines.rerank, undefined);
  const record = azureRecord({
    config: {
      endpoint: 'https://example.services.ai.azure.com/api/projects/prod/openai/v1',
      apiKey: 'az-key',
    },
  });
  const [model] = await azureUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: [{
      upstreamModelId: 'decision-prod',
      kind: 'decision',
      endpoints: { decision: {} },
    }],
  });
  assertExists(model);

  let seenUrl = '';
  await withMockedFetch(
    request => {
      seenUrl = request.url;
      return jsonResponse({ answers: [] });
    },
    async () => {
      const result = await runAzureOp('decision', record, model, {
        sourceProtocol: 'typesafe-systemone',
        raw: { model: 'decision-prod', state: 'hi', questions: [{ type: 'noul', name: 'q' }] },
        state: { kind: 'text', value: 'hi' },
        questions: [{ type: 'noul', name: 'q' }],
      });
      assertEquals(result.outcome.kind, 'result');
    },
  );
  assertEquals(seenUrl, 'https://example.services.ai.azure.com/v1/systemone');
});

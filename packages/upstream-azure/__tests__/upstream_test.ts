import { test } from 'vitest';

import { azureUpstreamPlugin } from '../src/index.ts';
import { createFillEmptyNamespaceDescriptionsStage } from '../src/pipelines/common/stages/fill-empty-namespace-descriptions.ts';
import { getHeader, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  assertEquals,
  assertExists,
  collectManagedStream,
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
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamPipeline,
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

const getModels = (record: UpstreamRecord, manualModels: readonly UpstreamModelConfig[]) =>
  azureUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels,
  });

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

const runOp = async <Op extends UpstreamOperation>(
  op: Op,
  record: UpstreamRecord,
  model: UpstreamModel,
  payload: UpstreamPayload<Op>,
) => {
  const pipeline = azureUpstreamPlugin.pipelines[op];
  assertExists(pipeline);
  const entry = mountUpstreamEntry(op, pipeline);
  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    'http.headers': [],
    upstream: toUpstreamSnapshot(record),
    model,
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

test('azureUpstreamPlugin projects configured models into upstream models', async () => {
  const models = await getModels(azureRecord({ flagOverrides: { 'vendor-qwen': true } }), defaultAzureModels);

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

test('azureUpstreamPlugin sends upstream model ids, fills empty namespace descriptions, and preserves canary', async () => {
  const record = azureRecord();
  const [upstreamModel] = await getModels(record, defaultAzureModels);
  assertExists(upstreamModel);
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];

  await withMockedFetch(
    async request => {
      seen.push({
        url: request.url,
        body: (await request.json()) as Record<string, unknown>,
      });
      return request.url.endsWith('/embeddings')
        ? jsonResponse({ object: 'list', data: [] })
        : sseResponse();
    },
    async () => {
      const chat = await runOp('openaiChatCompletions', record, upstreamModel, {
        model: 'gpt-public',
        messages: [{ role: 'user', content: 'hello' }],
      });
      const responses = await runOp('openaiResponses', record, upstreamModel, {
        model: 'gpt-public',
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
      const embeddings = await runOp('openaiEmbeddings', record, upstreamModel, {
        model: 'gpt-public',
        input: 'hello',
      });

      assertEquals(chat.outcome.kind, 'stream');
      assertEquals(responses.outcome.kind, 'stream');
      assertEquals(embeddings.outcome.kind, 'result');
      assertEquals(chat.usageModelKey, undefined);
      assertEquals(responses.usageModelKey, undefined);
      assertEquals(embeddings.usageModelKey, undefined);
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
  assertEquals(
    seen.map(item => item.body.model),
    ['gpt-prod', 'gpt-prod', 'gpt-prod'],
  );
  const responsesInput = seen[1]?.body.input as Array<{ tools: Array<{ description: string }> }>;
  assertEquals(responsesInput[0]?.tools[0]?.description, 'Tools in the functions namespace.');

  // Stage contract canary check for fill-empty-namespace-descriptions.
  const space = withCanarySpace(upstreamOperationFacts<'openaiResponses'>());
  let seenPayload: CanonicalOpenAIResponsesPayload | undefined;
  const terminal = space.defineStage({
    name: 'capture',
    request: { needs: { payload: required<CanonicalOpenAIResponsesPayload>() } },
    return: { provides: { http: required<HttpResponseFact | null>(), [PIPELINE_CANARY_KEY]: optional<unknown>() } },
    execute: async facts => {
      seenPayload = facts.payload;
      return withCanaryResponse({ http: null }, 'azure-ns-canary');
    },
  });
  const entry = asEntry(space.compose('test:azure-ns', {
    entry: { payload: required<CanonicalOpenAIResponsesPayload>() },
    exit: withCanaryExit({ http: required<HttpResponseFact | null>() }),
    stages: [createFillEmptyNamespaceDescriptionsStage<'openaiResponses'>()],
    ending: terminal,
  }));
  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    payload: {
      model: 'gpt-prod',
      input: [],
      tools: [{
        type: 'namespace',
        name: 'crm',
        description: '',
        tools: [{ type: 'function', name: 'get', description: 'Get', parameters: {} }],
      }],
    },
  }, { services: stubUpstreamServices() });
  const stageResult = await call;
  host.abort(call).discard();
  host.close();
  await settle();
  assertEquals(stageResult[PIPELINE_CANARY_KEY], 'azure-ns-canary');
  assertEquals((seenPayload?.tools?.[0] as { description?: string } | undefined)?.description, 'Tools in the crm namespace.');
});

test('azureUpstreamPlugin preserves compact upstream errors through the OpenAI Responses pipeline', async () => {
  const record = azureRecord();
  const [upstreamModel] = await getModels(record, defaultAzureModels);
  assertExists(upstreamModel);

  await withMockedFetch(
    () => Promise.resolve(new Response('{"error":"upstream rejected the request"}', {
      status: 418,
      headers: { 'content-type': 'application/json', 'x-upstream-error': 'compact' },
    })),
    async () => {
      const result = await runOp('openaiResponsesCompact', record, upstreamModel, {
        model: 'gpt-public',
        input: [{ type: 'message', role: 'user', content: 'hello' }],
      });
      assertEquals(result.outcome.kind, 'error');
      if (result.outcome.kind !== 'error') throw new Error('expected upstream error');
      assertEquals(result.http?.status, 418);
      assertEquals(result.outcome.error.source, 'upstream');
      assertEquals(result.outcome.error.status, 418);
      assertEquals(getHeader(result.outcome.error.headers ?? [], 'x-upstream-error'), 'compact');
      assertEquals(result.outcome.error.body, { error: 'upstream rejected the request' });
    },
  );
});

test('azureUpstreamPlugin supports native Azure Anthropic Messages models', async () => {
  const record = azureRecord({
    config: {
      endpoint: 'https://example.services.ai.azure.com/anthropic/v1',
      apiKey: 'az-key',
    },
  });
  const [upstreamModel] = await getModels(record, [
    {
      upstreamModelId: 'claude-prod',
      publicModelId: 'claude-public',
      kind: 'chat',
      endpoints: { anthropicMessages: {} },
    },
  ]);
  assertExists(upstreamModel);
  const seen: Array<{ url: string; xApiKey: string | null; version: string | null; body: Record<string, unknown>; beta: string | null }> = [];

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
      return request.url.endsWith('/count_tokens')
        ? jsonResponse({ input_tokens: 7 })
        : sseResponse();
    },
    async () => {
      const messages = await runOp('anthropicMessages', record, upstreamModel, {
        body: { model: 'claude-public', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
        anthropicBeta: ['context-1m'],
      });
      const count = await runOp('anthropicMessagesCountTokens', record, upstreamModel, {
        body: { model: 'claude-public', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
        anthropicBeta: ['context-1m', 'advanced-tool-use'],
      });
      assertEquals(messages.outcome.kind, 'stream');
      assertEquals(count.outcome, { kind: 'result', value: { input_tokens: 7 } });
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

test('azureUpstreamPlugin openaiImagesEdits posts multipart with model replaced by upstream model id and api-version=preview', async () => {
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
      const [model] = await getModels(record, [{
        upstreamModelId: 'gpt-image-2',
        kind: 'image',
        endpoints: { openaiImagesEdits: {} },
      }]);
      assertExists(model);
      const result = await runOp('openaiImagesEdits', record, model, {
        parameters: { prompt: 'replace sky' },
        images: [{
          type: 'upload',
          file: { name: 'photo.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]) },
        }],
      });
      assertEquals(result.http?.status, 200);
      assertEquals(result.outcome.kind, 'result');
    },
  );
  assertEquals(observedUrl, 'https://example.openai.azure.com/openai/v1/images/edits?api-version=preview');
  assertEquals(observedForm?.get('model'), 'gpt-image-2');
  assertEquals(observedForm?.get('prompt'), 'replace sky');
});

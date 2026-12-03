import { test } from 'vitest';

import { customUpstreamPlugin } from '../src/index.ts';
import { asEntry } from '@floway-dev/pipeline';
import type { ModelPricing } from '@floway-dev/protocols/common';
import { parseRerankRequest } from '@floway-dev/protocols/rerank';
import {
  assertEquals,
  assertExists,
  collectManagedStream,
  createTestHostScope,
  jsonResponse,
  sseResponse,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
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

interface BuildOptions {
  ingressHeadersRules?: { key: string; value: string | null }[];
  modelsFetchEnabled?: boolean;
}

const buildCustomUpstream = (options: BuildOptions = {}): UpstreamRecord => ({
  id: 'up_custom',
  kind: 'custom',
  name: 'Custom Provider',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-test',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: options.ingressHeadersRules ?? [],
    modelsFetch: { enabled: options.modelsFetchEnabled ?? true, authStyle: 'bearer' },
  },
});

const getModels = (record: UpstreamRecord, manualModels?: readonly UpstreamModelConfig[]) =>
  customUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    ...(manualModels === undefined ? {} : { manualModels }),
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
  const pipeline = customUpstreamPlugin.pipelines[op];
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
  const record = buildCustomUpstream({ modelsFetchEnabled: false });

  let fetchCalls = 0;
  await withMockedFetch(
    () => {
      fetchCalls++;
      return jsonResponse({ object: 'list', data: [{ id: 'should-not-appear' }] });
    },
    async () => {
      const models = await getModels(record, manualModels);
      assertEquals(models.length, 1);
      assertEquals(models[0]?.id, 'manual-only');
      assertEquals(models[0]?.upstreamModelId, 'manual-only');
      assertEquals(models[0]?.opaqueBlobCompatibilityScope, { bindToUpstream: true });
      assertEquals(models[0]?.chat, { image_detail_original: true });
    },
  );
  assertEquals(fetchCalls, 0);
});

test('A manual model whose upstreamModelId matches an auto-fetched id overrides the auto entry', async () => {
  const manualPricing: ModelPricing = { entries: [{ rates: { input_tokens: '1', output_tokens: '2' } }] };
  const manualModels: UpstreamModelConfig[] = [
    {
      upstreamModelId: 'shared-id',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
      display_name: 'Manual Override',
      pricing: manualPricing,
    },
  ];
  const record = buildCustomUpstream();

  await withMockedFetch(
    () => jsonResponse({
      object: 'list',
      data: [
        { id: 'shared-id', display_name: 'Auto Version', pricing: { entries: [{ rates: { input_tokens: '99', output_tokens: '99' } }] } },
        { id: 'auto-only' },
      ],
    }),
    async () => {
      const models = await getModels(record, manualModels);
      assertEquals(models.map(m => m.id), ['shared-id', 'auto-only']);
      assertEquals(models[0]?.display_name, 'Manual Override');
      assertEquals(models[0]?.pricing, manualPricing);
    },
  );
});

test('a manual model without explicit pricing stays unpriced even when its shadowed auto row has pricing', async () => {
  const autoPricing: ModelPricing = { entries: [{ rates: { input_tokens: '3', output_tokens: '12' } }] };
  const manualModels: UpstreamModelConfig[] = [{ upstreamModelId: 'shared-id', kind: 'chat', endpoints: { openaiChatCompletions: {} } }];
  const record = buildCustomUpstream();

  await withMockedFetch(
    () => jsonResponse({
      object: 'list',
      data: [{ id: 'shared-id', pricing: autoPricing }],
    }),
    async () => {
      const models = await getModels(record, manualModels);
      assertEquals(models.length, 1);
      assertEquals(models[0]?.id, 'shared-id');
      assertEquals(models[0]?.pricing, undefined);
    },
  );
});

test('auto-fetched rerank models stay out of the routable provider catalog', async () => {
  const record = buildCustomUpstream();
  const models = await withMockedFetch(
    () => jsonResponse({ object: 'list', data: [{ id: 'auto-reranker', kind: 'rerank' }, { id: 'chat-model', kind: 'chat' }] }),
    async () => await getModels(record),
  );
  assertEquals(models.map(model => model.id), ['chat-model']);
});

test('rerank pipeline uses the model target protocol, raw model id, and canonical path', async () => {
  const record = buildCustomUpstream({ modelsFetchEnabled: false });
  const [model] = await getModels(record, [{
    upstreamModelId: 'raw-reranker',
    publicModelId: 'public-reranker',
    kind: 'rerank',
    endpoints: { rerank: {} },
    rerankTarget: { protocol: 'cohere-v2' },
  }]);
  assertExists(model);
  let requestUrl: string | undefined;
  let requestBody: unknown;
  await withMockedFetch(
    async request => {
      requestUrl = request.url;
      requestBody = await request.json();
      return jsonResponse({ results: [] });
    },
    async () => {
      const result = await runOp(
        'rerank',
        record,
        model,
        parseRerankRequest('cohere-v1', { model: 'public-reranker', query: 'query', documents: ['one'], top_n: 1 }).request,
      );
      assertEquals(result.http?.status, 200);
      assertEquals(result.outcome.kind, 'result');
      if (result.outcome.kind !== 'result') throw new Error('Expected result');
      assertEquals(JSON.parse(new TextDecoder().decode(result.outcome.value)), { results: [] });
      assertEquals(result.usageModelKey, undefined);
    },
  );
  assertEquals(requestUrl, 'https://custom.example.com/v2/rerank');
  assertEquals(requestBody, { model: 'raw-reranker', query: 'query', documents: ['one'], top_n: 1 });
});

test('Custom provider forces stream=true for streaming endpoints and leaves count-tokens/embeddings alone', async () => {
  const record = buildCustomUpstream();
  const bodies: Record<string, Record<string, unknown>> = {};
  const betas: Record<string, string | null> = {};

  await withMockedFetch(
    async request => {
      const path = new URL(request.url).pathname;
      if (path === '/v1/models') {
        return jsonResponse({ object: 'list', data: [{ id: 'echo', object: 'model' }] });
      }

      bodies[path] = (await request.json()) as Record<string, unknown>;
      betas[path] = request.headers.get('anthropic-beta');
      if (path === '/v1/chat/completions' || path === '/v1/responses' || path === '/v1/messages') {
        return sseResponse();
      }
      if (path === '/v1/messages/count_tokens') return jsonResponse({ input_tokens: 1 });
      if (path === '/v1/embeddings') return jsonResponse({ object: 'list', data: [], model: 'echo' });
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [model] = await getModels(record);
      assertExists(model);
      await runOp('openaiChatCompletions', record, model, { model: 'echo', messages: [{ role: 'user', content: 'hi' }] });
      await runOp('openaiResponses', record, model, { model: 'echo', input: [] });
      await runOp('anthropicMessages', record, model, {
        body: { model: 'echo', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m', 'advanced-tool-use'],
      });
      await runOp('anthropicMessagesCountTokens', record, model, {
        body: { model: 'echo', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m', 'advanced-tool-use'],
      });
      await runOp('openaiEmbeddings', record, model, { model: 'echo', input: 'hi' });
    },
  );

  assertEquals(bodies['/v1/chat/completions']?.stream, true);
  assertEquals(bodies['/v1/responses']?.stream, true);
  assertEquals(bodies['/v1/messages']?.stream, true);
  assertEquals('stream' in (bodies['/v1/messages/count_tokens'] ?? {}), false);
  assertEquals('stream' in (bodies['/v1/embeddings'] ?? {}), false);
  assertEquals(betas['/v1/messages'], 'context-1m,advanced-tool-use');
  assertEquals(betas['/v1/messages/count_tokens'], 'context-1m,advanced-tool-use');
  assertEquals(betas['/v1/chat/completions'], null);
});

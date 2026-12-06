import { describe, expect, test } from 'vitest';

import { customUpstreamPlugin } from '../src/index.ts';
import { compile, createHostScope, type HostScope } from '@floway-dev/pipeline';
import type { ModelPricing } from '@floway-dev/protocols/common';
import { parseRerankRequest } from '@floway-dev/protocols/rerank';
import { jsonResponse, sseResponse, stubUpstreamRuntimeRepo, stubUpstreamServices, withMockedFetch } from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  type Fetcher,
  type UpstreamModelConfig,
  type UpstreamOp,
  type UpstreamPipelineEntryFacts,
  type UpstreamPipelineExitFacts,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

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

const runCustomPipeline = async <Op extends UpstreamOp>(
  op: Op,
  facts: UpstreamPipelineEntryFacts<Op>,
  fetcher: Fetcher,
  onAnswer?: (answer: UpstreamPipelineExitFacts<Op>, host: HostScope) => void | Promise<void>,
): Promise<UpstreamPipelineExitFacts<Op>> => {
  const compiled = compile(customUpstreamPlugin.pipelines[op]!);
  const bgTasks: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
  });
  let call: Promise<UpstreamPipelineExitFacts<Op>> | null = null;
  let answer!: UpstreamPipelineExitFacts<Op>;
  let completed = false;
  try {
    call = host.run(compiled, facts, { services: stubUpstreamServices({ fetcher: () => fetcher }) });
    answer = await call;
    if (onAnswer !== undefined) await onAnswer(answer, host);
    completed = true;
  } finally {
    if (call !== null) host.cancel(call);
    if (completed) host.close();
    else {
      try {
        host.close();
      } catch {
        // Preserve original failure.
      }
    }
  }
  const background = await Promise.allSettled(bgTasks);
  expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  return answer;
};

describe('customUpstreamPlugin', () => {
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
        const models = await customUpstreamPlugin.getModels(record, {
          fetcher: directFetcher,
          repo: stubUpstreamRuntimeRepo(),
          manualModels,
        });
        expect(models).toHaveLength(1);
        expect(models[0]!.id).toBe('manual-only');
        expect(models[0]!.upstreamModelId).toBe('manual-only');
        expect(Array.isArray(models[0]!.enabledFlags)).toBe(true);
        expect(models[0]!.opaqueBlobCompatibilityScope).toEqual({ bindToUpstream: true });
        expect(models[0]!.chat).toEqual({ image_detail_original: true });
      },
    );
    expect(fetchCalls).toBe(0);
  });

  test('a manual model whose upstreamModelId matches an auto-fetched id overrides the auto entry', async () => {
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
        const models = await customUpstreamPlugin.getModels(record, {
          fetcher: directFetcher,
          repo: stubUpstreamRuntimeRepo(),
          manualModels,
        });
        expect(models.map(m => m.id)).toEqual(['shared-id', 'auto-only']);
        expect(models[0]!.display_name).toBe('Manual Override');
        expect(models[0]!.pricing).toEqual(manualPricing);
      },
    );
  });

  test('a manual model without explicit pricing stays unpriced even when its shadowed auto row has pricing', async () => {
    const autoPricing: ModelPricing = { entries: [{ rates: { input_tokens: '3', output_tokens: '12' } }] };
    const manualModels: UpstreamModelConfig[] = [{ upstreamModelId: 'shared-id', kind: 'chat', endpoints: { openaiChatCompletions: {} } }];

    await withMockedFetch(
      () => jsonResponse({
        object: 'list',
        data: [{ id: 'shared-id', pricing: autoPricing }],
      }),
      async () => {
        const models = await customUpstreamPlugin.getModels(buildCustomUpstream(), {
          fetcher: directFetcher,
          repo: stubUpstreamRuntimeRepo(),
          manualModels,
        });
        expect(models).toHaveLength(1);
        expect(models[0]?.id).toBe('shared-id');
        expect(models[0]?.pricing).toBeUndefined();
      },
    );
  });

  test('auto-fetched rerank models stay out of the routable provider catalog', async () => {
    const models = await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'auto-reranker', kind: 'rerank' }, { id: 'chat-model', kind: 'chat' }] }),
      async () => await customUpstreamPlugin.getModels(buildCustomUpstream(), {
        fetcher: directFetcher,
        repo: stubUpstreamRuntimeRepo(),
      }),
    );
    expect(models.map(model => model.id)).toEqual(['chat-model']);
  });

  test('rerank pipeline uses model target protocol, raw model id, canonical path, and returns Uint8Array bytes', async () => {
    const record = buildCustomUpstream({ modelsFetchEnabled: false });
    const [model] = await customUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'raw-reranker',
        publicModelId: 'public-reranker',
        kind: 'rerank',
        endpoints: { rerank: {} },
        rerankTarget: { protocol: 'cohere-v2' },
      }],
    });
    let requestUrl = '';
    let requestBody: unknown;

    const answer = await runCustomPipeline(
      'rerank',
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: parseRerankRequest('cohere-v1', { model: 'public-reranker', query: 'query', documents: ['one'], top_n: 1 }).request,
      },
      async (url, init) => {
        requestUrl = url;
        requestBody = JSON.parse(await new Response(init.body).text());
        return jsonResponse({ results: [] });
      },
    );

    expect(requestUrl).toBe('https://custom.example.com/v2/rerank');
    expect(requestBody).toEqual({ model: 'raw-reranker', query: 'query', documents: ['one'], top_n: 1 });
    expect(answer.outcome.kind).toBe('result');
    if (answer.outcome.kind === 'result') {
      expect(answer.outcome.value).toBeInstanceOf(Uint8Array);
      expect(JSON.parse(textDecoder.decode(answer.outcome.value))).toEqual({ results: [] });
    }
  });

  test('forces stream=true for streaming endpoints, leaves count_tokens/embeddings alone, and validates Chat Completions expectedChoices', async () => {
    const record = buildCustomUpstream();
    const snapshot = toUpstreamSnapshot(record);
    const [model] = await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'echo', object: 'model' }] }),
      async () => await customUpstreamPlugin.getModels(record, {
        fetcher: directFetcher,
        repo: stubUpstreamRuntimeRepo(),
      }),
    );

    const bodies: Record<string, Record<string, unknown>> = {};
    const betas: Record<string, string | null> = {};
    const fetcher: Fetcher = async (url, init) => {
      const path = new URL(url).pathname;
      bodies[path] = JSON.parse(await new Response(init.body).text()) as Record<string, unknown>;
      betas[path] = new Headers(init.headers).get('anthropic-beta');
      if (path === '/v1/chat/completions') {
        return sseResponse(
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"echo","choices":[{"index":0,"delta":{"content":"a"},"finish_reason":"stop"}]}\n\n',
        );
      }
      if (path === '/v1/responses') {
        return sseResponse('event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"r1","object":"response","created_at":1,"status":"completed","model":"echo","output":[]}}\n\n');
      }
      if (path === '/v1/messages') return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      if (path === '/v1/messages/count_tokens') return jsonResponse({ input_tokens: 1 });
      if (path === '/v1/embeddings') return jsonResponse({ object: 'list', data: [], model: 'echo' });
      throw new Error(`Unhandled fetch ${url}`);
    };

    const chatErrors: string[] = [];
    await runCustomPipeline(
      'openaiChatCompletions',
      { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'echo', messages: [{ role: 'user', content: 'hi' }], n: 2 } },
      fetcher,
      async (answer, host) => {
        expect(answer.outcome.kind).toBe('stream');
        if (answer.outcome.kind !== 'stream') return;
        for await (const item of host.openStream(answer.outcome.stream)) {
          if (!item.ok) chatErrors.push(item.error.kind);
        }
      },
    );
    expect(chatErrors).toEqual(['incomplete']);

    await runCustomPipeline(
      'openaiResponses',
      { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'echo', input: [] } },
      fetcher,
      async (answer, host) => {
        if (answer.outcome.kind === 'stream') {
          for await (const item of host.openStream(answer.outcome.stream)) expect(item.ok).toBe(true);
        }
      },
    );
    await runCustomPipeline(
      'anthropicMessages',
      {
        'http.headers': [],
        upstream: snapshot,
        model: model!,
        payload: {
          body: { model: 'echo', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
          anthropicBeta: ['context-1m', 'advanced-tool-use'],
        },
      },
      fetcher,
      async (answer, host) => {
        if (answer.outcome.kind === 'stream') {
          for await (const item of host.openStream(answer.outcome.stream)) expect(item.ok).toBe(true);
        }
      },
    );
    const countAnswer = await runCustomPipeline(
      'anthropicMessagesCountTokens',
      {
        'http.headers': [],
        upstream: snapshot,
        model: model!,
        payload: {
          body: { model: 'echo', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
          anthropicBeta: ['context-1m', 'advanced-tool-use'],
        },
      },
      fetcher,
    );
    expect('usageModelKey' in countAnswer).toBe(false);
    await runCustomPipeline(
      'openaiEmbeddings',
      { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'echo', input: 'hi' } },
      fetcher,
    );

    expect(bodies['/v1/chat/completions']!.stream).toBe(true);
    expect(bodies['/v1/responses']!.stream).toBe(true);
    expect(bodies['/v1/messages']!.stream).toBe(true);
    expect('stream' in bodies['/v1/messages/count_tokens']!).toBe(false);
    expect('stream' in bodies['/v1/embeddings']!).toBe(false);
    expect(betas['/v1/messages']).toBe('context-1m,advanced-tool-use');
    expect(betas['/v1/messages/count_tokens']).toBe('context-1m,advanced-tool-use');
    expect(betas['/v1/chat/completions']).toBeNull();
  });
});

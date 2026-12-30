import { describe, expect, test } from 'vitest';

import { customUpstreamRegistration } from '../src/registration.ts';
import { directFetcher, isReplayableBody, readReplayableBody, type Fetcher, type FetchInit } from '@floway-dev/http';
import { isStream, type HostScope } from '@floway-dev/pipeline';
import type { ModelPricing } from '@floway-dev/pricing';
import { jsonResponse, runPipeline, sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import { parseRerankRequest } from '@floway-dev/translate/rerank';
import {
  toUpstreamSnapshot,
  type UpstreamModelConfig,
  type ProtocolOp,
  type OperationResponse,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo, stubUpstreamServices, type UpstreamPipelineRequest } from '@floway-dev/upstream/testing';
import type { ModelEndpoints } from '@floway-dev/upstream-shared';

const readBodyJson = async (body: FetchInit['body']): Promise<unknown> =>
  JSON.parse(await new Response(isReplayableBody(body) ? await readReplayableBody(body) : (body ?? null)).text());

interface BuildOptions {
  endpoints?: ModelEndpoints;
  ingressHeadersRules?: { key: string; value: string | null }[];
  modelsFetchEnabled?: boolean;
}

const buildCustomUpstream = (options: BuildOptions = {}): UpstreamRecord & { readonly version: number } => ({
  id: 'up_custom',
  kind: 'custom',
  version: 1,
  name: 'Custom Provider',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-test',
    endpoints: options.endpoints ?? { openaiChatCompletions: {} },
    ingressHeadersRules: options.ingressHeadersRules ?? [],
    modelsFetch: { enabled: options.modelsFetchEnabled ?? true, authStyle: 'bearer' },
  },
});

const runCustomPipeline = async <Op extends ProtocolOp>(
  op: Op,
  req: UpstreamPipelineRequest<Op>,
  fetcher: Fetcher,
  onResponse?: (res: OperationResponse<Op>, host: HostScope) => void | Promise<void>,
): Promise<OperationResponse<Op>> => {
  const result = await runPipeline(
    customUpstreamRegistration.pipelines[op]!,
    req,
    stubUpstreamServices({ http: { fetcher: () => fetcher } }),
    onResponse === undefined ? {} : { onResponse },
  );
  expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
  return result.response;
};

describe('customUpstreamRegistration', () => {
  test('exposes all 15 custom pipelines on customUpstreamRegistration.pipelines', () => {
    expect(Object.keys(customUpstreamRegistration.pipelines).sort()).toEqual([
      'alphaSearch',
      'anthropicMessages',
      'anthropicMessagesCountTokens',
      'decision',
      'geminiGenerateContent',
      'geminiGenerateContentCountTokens',
      'openaiAudioSpeech',
      'openaiAudioTranscriptions',
      'openaiChatCompletions',
      'openaiCompletions',
      'openaiEmbeddings',
      'openaiImagesEdits',
      'openaiImagesGenerations',
      'openaiResponses',
      'openaiResponsesInputTokens',
      'rerank',
    ]);
  });

  test('getModels returns only manual models and never fetches when modelsFetch is disabled', async () => {
    const manualModels: UpstreamModelConfig[] = [
      {
        upstreamModelId: 'manual-only',
        kind: 'generation',
        endpoints: { openaiChatCompletions: {} },
        display_name: 'Manual Only',
        generation: { image_detail_original: true },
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
        const models = await customUpstreamRegistration.getModels(record, {
          fetcher: directFetcher,
          repo: stubUpstreamRuntimeRepo(),
          manualModels,
        });
        expect(models).toHaveLength(1);
        expect(models[0]!.id).toBe('manual-only');
        expect(models[0]!.upstreamModelId).toBe('manual-only');
        expect(models[0]!.options.anthropicMessagesStripBillingAttribution).toBe(true);
        expect(models[0]!.opaqueBlobCompatibilityScope).toEqual({ bindToUpstream: true });
        expect(models[0]!.generation).toEqual({ image_detail_original: true });
      },
    );
    expect(fetchCalls).toBe(0);
  });

  test('a manual model whose upstreamModelId matches an auto-fetched id overrides the auto entry', async () => {
    const manualPricing: ModelPricing = { entries: [{ rates: { input_tokens: '1', output_tokens: '2' } }] };
    const manualModels: UpstreamModelConfig[] = [
      {
        upstreamModelId: 'shared-id',
        kind: 'generation',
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
        const models = await customUpstreamRegistration.getModels(record, {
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
    const manualModels: UpstreamModelConfig[] = [{ upstreamModelId: 'shared-id', kind: 'generation', endpoints: { openaiChatCompletions: {} } }];

    await withMockedFetch(
      () => jsonResponse({
        object: 'list',
        data: [{ id: 'shared-id', pricing: autoPricing }],
      }),
      async () => {
        const models = await customUpstreamRegistration.getModels(buildCustomUpstream(), {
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

  test('auto-fetched rerank and decision models stay out of the routable provider catalog', async () => {
    const models = await withMockedFetch(
      () => jsonResponse({
        object: 'list',
        data: [
          { id: 'auto-reranker', kind: 'rerank' },
          { id: 'auto-decision', kind: 'decision' },
          { id: 'gen-model', kind: 'generation' },
        ],
      }),
      async () => await customUpstreamRegistration.getModels(buildCustomUpstream(), {
        fetcher: directFetcher,
        repo: stubUpstreamRuntimeRepo(),
      }),
    );
    expect(models.map(model => model.id)).toEqual(['gen-model']);
  });

  test('auto-fetched image-only generation models and gpt-image-* ids resolve image endpoints and explicit modalities', async () => {
    const imageOnlyModalities = { input: ['text'], output: ['image'] } as const;
    const rawCatalog = {
      object: 'list',
      data: [
        { id: 'floway-image-only', kind: 'generation', generation: { modalities: imageOnlyModalities } },
        { id: 'gpt-image-2' },
      ],
    };

    const openaiModels = await withMockedFetch(
      () => jsonResponse(rawCatalog),
      async () => await customUpstreamRegistration.getModels(
        buildCustomUpstream({ endpoints: { openaiChatCompletions: {} } }),
        { fetcher: directFetcher, repo: stubUpstreamRuntimeRepo() },
      ),
    );
    expect(openaiModels.map(model => ({
      id: model.id,
      kind: model.kind,
      endpoints: model.endpoints,
      generation: model.generation,
    }))).toEqual([
      {
        id: 'floway-image-only',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
        generation: { modalities: imageOnlyModalities },
      },
      {
        id: 'gpt-image-2',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
        generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
      },
    ]);

    const geminiModels = await withMockedFetch(
      () => jsonResponse({
        object: 'list',
        data: [{ id: 'gemini-image-only', kind: 'generation', generation: { modalities: imageOnlyModalities } }],
      }),
      async () => await customUpstreamRegistration.getModels(
        buildCustomUpstream({ endpoints: { geminiGenerateContent: {} } }),
        { fetcher: directFetcher, repo: stubUpstreamRuntimeRepo() },
      ),
    );
    expect(geminiModels.map(model => ({
      id: model.id,
      kind: model.kind,
      endpoints: model.endpoints,
      generation: model.generation,
    }))).toEqual([
      {
        id: 'gemini-image-only',
        kind: 'generation',
        endpoints: { geminiGenerateContent: {} },
        generation: { modalities: imageOnlyModalities },
      },
    ]);
  });

  test('rerank pipeline uses rerankTarget protocol, raw model id, canonical path, and decodes canonical rerank response', async () => {
    const record = buildCustomUpstream({ modelsFetchEnabled: false });
    const [model] = await customUpstreamRegistration.getModels(record, {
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

    const res = await runCustomPipeline(
      'rerank',
      {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: parseRerankRequest('cohere-v1', { model: 'public-reranker', query: 'query', documents: ['one'], top_n: 1 }).request,
      },
      async (url, init) => {
        requestUrl = url;
        requestBody = await readBodyJson(init.body);
        return jsonResponse({ results: [] });
      },
    );

    expect(requestUrl).toBe('https://custom.example.com/v2/rerank');
    expect(requestBody).toEqual({ model: 'raw-reranker', query: 'query', documents: ['one'], top_n: 1 });
    expect(res.response.ok).toBe(true);
    if (res.response.ok) {
      expect(res.response.value.head.status).toBe(200);
      expect(res.response.value.body).toEqual({ raw: { results: [] }, results: [] });
    }
  });

  test('handles openaiResponses generate (SSE) and compact (unary JSON widened to synthetic SSE via toCompactPayloadShape)', async () => {
    const record = buildCustomUpstream({ modelsFetchEnabled: false });
    const snapshot = toUpstreamSnapshot(record);
    const [model] = await customUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'gpt-5',
        kind: 'generation',
        endpoints: { openaiResponses: {} },
      }],
    });

    const bodies: Record<string, Record<string, unknown>> = {};
    const fetcher: Fetcher = async (url, init) => {
      const path = new URL(url).pathname;
      bodies[path] = await readBodyJson(init.body) as Record<string, unknown>;
      if (path === '/v1/responses') {
        return sseResponse('event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"r1","object":"response","created_at":1,"status":"completed","model":"gpt-5","output":[]}}\n\n');
      }
      if (path === '/v1/responses/compact') {
        return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
      }
      throw new Error(`Unhandled fetch ${url}`);
    };

    const sharedPayload = {
      input: [{ type: 'message' as const, role: 'user' as const, content: 'hello' }],
      instructions: 'Be concise.',
      temperature: 0.4,
      store: true,
      tools: [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object', properties: {} } }],
    };

    const seenResponseEvents: string[] = [];
    await runCustomPipeline(
      'openaiResponses',
      { 'inbound.http.headers': [], upstream: snapshot, model: model!, payload: sharedPayload, action: 'generate' },
      fetcher,
      async (res, host) => {
        expect(res.response.ok && isStream(res.response.value.body)).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
          if (item.ok) seenResponseEvents.push(item.value.type);
        }
      },
    );
    expect(seenResponseEvents).toEqual(['response.created', 'response.in_progress', 'response.completed']);
    expect(bodies['/v1/responses']).toMatchObject({
      model: 'gpt-5',
      stream: true,
      instructions: 'Be concise.',
      temperature: 0.4,
      tools: sharedPayload.tools,
    });

    let compactTerminal: unknown;
    await runCustomPipeline(
      'openaiResponses',
      { 'inbound.http.headers': [], upstream: snapshot, model: model!, payload: sharedPayload, action: 'compact' },
      fetcher,
      async (res, host) => {
        expect(res.response.ok && isStream(res.response.value.body)).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
          if (item.ok && item.value.type === 'response.completed') {
            compactTerminal = item.value.response;
          }
        }
      },
    );
    expect(compactTerminal).toEqual({
      id: 'cmp_1',
      object: 'response.compaction',
      output: [],
    });
    expect(bodies['/v1/responses/compact']).toEqual({
      model: 'gpt-5',
      instructions: 'Be concise.',
      input: sharedPayload.input,
    });
  });

  test('forces stream=true for streaming endpoints, leaves count_tokens/embeddings alone, and validates Chat Completions expectedChoices', async () => {
    const record = buildCustomUpstream();
    const snapshot = toUpstreamSnapshot(record);
    const [model] = await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'echo', object: 'model' }] }),
      async () => await customUpstreamRegistration.getModels(record, {
        fetcher: directFetcher,
        repo: stubUpstreamRuntimeRepo(),
      }),
    );

    const bodies: Record<string, Record<string, unknown>> = {};
    const betas: Record<string, string | null> = {};
    const fetcher: Fetcher = async (url, init) => {
      const path = new URL(url).pathname;
      bodies[path] = await readBodyJson(init.body) as Record<string, unknown>;
      betas[path] = new Headers(init.headers).get('anthropic-beta');
      if (path === '/v1/chat/completions') {
        return sseResponse(
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"echo","choices":[{"index":0,"delta":{"content":"a"},"finish_reason":"stop"}]}\n\n',
        );
      }
      if (path === '/v1/responses') {
        return sseResponse('event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"r1","object":"response","created_at":1,"status":"completed","model":"echo","output":[]}}\n\n');
      }
      if (path === '/v1/responses/input_tokens') return jsonResponse({ object: 'response.input_tokens', input_tokens: 7 });
      if (path === '/v1/messages') return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      if (path === '/v1/messages/count_tokens') return jsonResponse({ input_tokens: 1 });
      if (path === '/v1/embeddings') return jsonResponse({ object: 'list', data: [], model: 'echo' });
      if (path === '/v1/audio/speech') {
        return new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      }
      throw new Error(`Unhandled fetch ${url}`);
    };

    const chatErrors: string[] = [];
    await runCustomPipeline(
      'openaiChatCompletions',
      { 'inbound.http.headers': [], upstream: snapshot, model: model!, payload: { messages: [{ role: 'user', content: 'hi' }], n: 2 } },
      fetcher,
      async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          if (!item.ok) chatErrors.push(item.error.kind);
        }
      },
    );
    expect(chatErrors).toEqual(['incomplete']);

    await runCustomPipeline(
      'openaiResponses',
      { 'inbound.http.headers': [], upstream: snapshot, model: model!, payload: { input: [] }, action: 'generate' },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const item of host.open(res.response.value.body)) expect(item.ok).toBe(true);
        }
      },
    );
    await runCustomPipeline(
      'anthropicMessages',
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model: model!,
        payload: { max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m', 'advanced-tool-use'],
      },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const item of host.open(res.response.value.body)) expect(item.ok).toBe(true);
        }
      },
    );
    const countRes = await runCustomPipeline(
      'anthropicMessagesCountTokens',
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model: model!,
        payload: { max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m', 'advanced-tool-use'],
      },
      fetcher,
    );
    expect(countRes.response.ok).toBe(true);
    const responsesCountRes = await runCustomPipeline(
      'openaiResponsesInputTokens',
      { 'inbound.http.headers': [], upstream: snapshot, model: model!, payload: { input: [{ type: 'message', role: 'user', content: 'hi' }] } },
      fetcher,
    );
    expect(responsesCountRes.response.ok).toBe(true);
    if (responsesCountRes.response.ok) {
      expect(responsesCountRes.response.value.body).toEqual({ object: 'response.input_tokens', input_tokens: 7 });
    }
    await runCustomPipeline(
      'openaiEmbeddings',
      { 'inbound.http.headers': [], upstream: snapshot, model: model!, payload: { input: 'hi' } },
      fetcher,
    );
    const speechChunks: Uint8Array[] = [];
    await runCustomPipeline(
      'openaiAudioSpeech',
      { 'inbound.http.headers': [], upstream: snapshot, model: model!, payload: { input: 'hello', voice: 'alloy' } },
      fetcher,
      async (res, host) => {
        expect(res.response.ok && isStream(res.response.value.body)).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
          if (item.ok && item.value.kind === 'audio') speechChunks.push(item.value.chunk);
        }
      },
    );
    expect(speechChunks).toEqual([new Uint8Array([0x49, 0x44, 0x33])]);

    expect(bodies['/v1/chat/completions']!.stream).toBe(true);
    expect(bodies['/v1/responses']!.stream).toBe(true);
    expect(bodies['/v1/messages']!.stream).toBe(true);
    expect('stream' in bodies['/v1/responses/input_tokens']!).toBe(false);
    expect('stream' in bodies['/v1/messages/count_tokens']!).toBe(false);
    expect('stream' in bodies['/v1/embeddings']!).toBe(false);
    expect(bodies['/v1/audio/speech']).toEqual({ input: 'hello', voice: 'alloy', model: 'echo' });
    expect(betas['/v1/messages']).toBe('context-1m,advanced-tool-use');
    expect(betas['/v1/messages/count_tokens']).toBe('context-1m,advanced-tool-use');
    expect(betas['/v1/chat/completions']).toBeNull();
  });
});

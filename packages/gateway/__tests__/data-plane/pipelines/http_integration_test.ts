import type { ExecutionContext } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { createStrictWaitUntil } from './strict-wait-until.ts';
import { createApp } from '../../../src/app.ts';
import {
  createGatewayServices,
  createSubRequestServices,
} from '../../../src/data-plane/pipelines/common/services.ts';
import { createDataPlanePipelines } from '../../../src/data-plane/pipelines/http.ts';
import { createRunUpstreamFetcher } from '../../../src/dial/per-request.ts';
import { openDumpAccumulator } from '../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../src/dump/registry.ts';
import { MODEL_CATALOG_REVISION } from '../../../src/repo/models-cache-contract.ts';
import { tokenCountsFromUsage } from '../../../src/repo/usage-metrics.ts';
import { upstreamPluginsByKind } from '../../../src/upstreams/plugins.ts';
import { installDumpStubs } from '../../dump/test-fixtures.ts';
import { seedModelsCache } from '../../repo/models-cache-fixture.ts';
import { saveUpstreamForTest } from '../../repo/upstreams.ts';
import {
  buildCustomUpstreamRecord,
  copilotModels,
  MOCKED_FETCH_EGRESS,
  setupAppTest,
  sseOpenAIResponsesResponse,
  sseResponse,
  warmModelsForTest,
} from '../../test-utils/app.ts';
import { flushBackground } from '../../test-utils/background-tracker.ts';
import { installWorkerWebSocketRuntime } from '../../test-utils/worker-websocket.ts';
import type { Fetcher, HttpHeaders, HttpResponseFact, HttpTransportResult } from '@floway-dev/http';
import { createHostScope, required } from '@floway-dev/pipeline';
import {
  createInMemoryImageProcessor,
  getFetch,
  initFetch,
  initSocketDial,
  resetSocketDialForTesting,
  type SocketDial,
} from '@floway-dev/platform';
import { jsonResponse } from '@floway-dev/test-utils';
import {
  httpTerminal,
  toUpstreamSnapshot,
  upstreamEntrySlots,
  upstreamOperationFacts,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { clearInProcessCopilotTokenCache } from '@floway-dev/upstream-copilot';
import { customUpstreamPlugin } from '@floway-dev/upstream-custom';

const withStubbedFetcher = async <T>(
  handler: Fetcher,
  fn: () => Promise<T>,
): Promise<T> => {
  const previous = getFetch();
  initFetch(handler);
  try {
    return await fn();
  } finally {
    initFetch(previous);
  }
};

const makeCustomModel = (overrides: Partial<UpstreamModel> & Pick<UpstreamModel, 'id' | 'kind' | 'endpoints'>): UpstreamModel => ({
  upstreamModelId: overrides.id,
  limits: { max_context_window_tokens: 128_000, max_output_tokens: 16_384 },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  enabledFlags: [],
  ...overrides,
});

const seedCustomUpstreamWithModels = async (
  repo: Awaited<ReturnType<typeof setupAppTest>>['repo'],
  upstream: UpstreamRecord,
  models: readonly UpstreamModel[],
): Promise<void> => {
  await saveUpstreamForTest(repo.upstreams, upstream);
  const stored = (await repo.upstreams.getById(upstream.id))!;
  await seedModelsCache(repo.upstreams, upstream.id, {
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models,
  });
};

describe('data-plane full wired HTTP & WebSocket integration', () => {
  it('mounts all 19 HTTP routes, Codex aliases, /v1/models, and WebSocket routes via createApp and rejects unknown paths before reading body or dumping', async () => {
    const { apiKey, repo } = await setupAppTest();
    await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
    const dumps = installDumpStubs(initDumpStore, initDumpBroker);
    const app = createApp({ imageProcessor: createInMemoryImageProcessor() });

    let unknownBodyPulled = false;
    const unreadBody = new ReadableStream<Uint8Array>({
      pull() {
        unknownBodyPulled = true;
        throw new Error('body stream should never be read for an unknown path');
      },
    }, new CountQueuingStrategy({ highWaterMark: 0 }));
    const unknownReq = new Request('https://gateway.test/v1/not-a-route', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.key}`,
        'content-type': 'application/json',
      },
      body: unreadBody,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const unknownRes = await app.fetch(unknownReq);
    expect(unknownRes.status).toBe(404);
    expect(unknownBodyPulled).toBe(false);
    expect(unknownReq.bodyUsed).toBe(false);
    await flushBackground();
    expect(dumps.stored).toHaveLength(0);

    // Direct invocation of httpEntry outside Hono exercises httpDispatchStage's 404 arm.
    const { httpEntry } = createDataPlanePipelines(upstreamPluginsByKind);
    const services = createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins: upstreamPluginsByKind,
      serverSecret: apiKey.serverSecret,
      imageProcessor: createInMemoryImageProcessor(),
    });
    const directBg = createStrictWaitUntil();
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: directBg.waitUntil,
    });
    const directCall = host.run(
      httpEntry,
      {
        'http.url': 'https://gateway.test/v1/unknown-direct',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': null,
        'serve.startedAt': Date.now(),
        auth: { apiKey, user: (await repo.users.getById(apiKey.userId))! },
      },
      { services },
    );
    const directAnswer = await directCall;
    expect(directAnswer.http?.status).toBe(404);
    host.discard(directCall);
    host.close();
    await directBg.drainAndExpectNoErrors();

    // Every one of the 19 data-plane HTTP routes + Codex aliases resolves through
    // servePipelineHttp + httpEntry (proving checkEntry accepts 'serve.startedAt').
    const httpRoutes: ReadonlyArray<{ readonly path: string; readonly body: string; readonly expectedStatuses: readonly number[] }> = [
      { path: '/v1/chat/completions', body: JSON.stringify({ model: 'missing-model', messages: [{ role: 'user', content: 'hi' }] }), expectedStatuses: [404] },
      { path: '/v1/responses', body: JSON.stringify({ model: 'missing-model', input: 'hi' }), expectedStatuses: [404] },
      { path: '/azure-api.codex/responses', body: JSON.stringify({ model: 'missing-model', input: 'hi' }), expectedStatuses: [404] },
      { path: '/v1/responses/compact', body: JSON.stringify({ model: 'missing-model', input: 'hi' }), expectedStatuses: [404] },
      { path: '/azure-api.codex/responses/compact', body: JSON.stringify({ model: 'missing-model', input: 'hi' }), expectedStatuses: [404] },
      { path: '/v1/messages', body: JSON.stringify({ model: 'missing-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }), expectedStatuses: [404] },
      { path: '/v1/messages/count_tokens', body: JSON.stringify({ model: 'missing-model', messages: [{ role: 'user', content: 'hi' }] }), expectedStatuses: [404] },
      { path: '/v1beta/models/missing-model:generateContent', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }), expectedStatuses: [404] },
      { path: '/v1beta/models/missing-model:countTokens', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }), expectedStatuses: [404] },
      { path: '/v1/completions', body: JSON.stringify({ model: 'missing-model', prompt: 'hi' }), expectedStatuses: [404] },
      { path: '/v1/embeddings', body: JSON.stringify({ model: 'missing-model', input: 'hi' }), expectedStatuses: [404] },
      { path: '/v1/images/generations', body: JSON.stringify({ model: 'missing-model', prompt: 'cat' }), expectedStatuses: [404] },
      { path: '/azure-api.codex/images/generations', body: JSON.stringify({ model: 'missing-model', prompt: 'cat' }), expectedStatuses: [404] },
      { path: '/v1/images/edits', body: JSON.stringify({ model: 'missing-model', prompt: 'cat', images: [] }), expectedStatuses: [400, 404] },
      { path: '/azure-api.codex/images/edits', body: JSON.stringify({ model: 'missing-model', prompt: 'cat', images: [] }), expectedStatuses: [400, 404] },
      { path: '/v1/audio/transcriptions', body: JSON.stringify({ model: 'missing-model' }), expectedStatuses: [400, 404] },
      { path: '/v1/rerank', body: JSON.stringify({ model: 'missing-model', query: 'q', documents: ['a'] }), expectedStatuses: [404] },
      { path: '/v2/rerank', body: JSON.stringify({ model: 'missing-model', query: 'q', documents: ['a'] }), expectedStatuses: [404] },
      { path: '/jina/v1/rerank', body: JSON.stringify({ model: 'missing-model', query: 'q', documents: ['a'] }), expectedStatuses: [404] },
      { path: '/voyage/v1/rerank', body: JSON.stringify({ model: 'missing-model', query: 'q', documents: ['a'] }), expectedStatuses: [404] },
      { path: '/v1/systemone', body: JSON.stringify({ model: 'missing-model', items: ['a'], query: 'q' }), expectedStatuses: [400, 404] },
      { path: '/v1/decisions', body: JSON.stringify({ model: 'missing-model', input: 'a' }), expectedStatuses: [400, 404] },
      { path: '/v1/alpha/search', body: JSON.stringify({ commands: {} }), expectedStatuses: [200] },
      { path: '/azure-api.codex/alpha/search', body: JSON.stringify({ commands: {} }), expectedStatuses: [200] },
    ];

    for (const route of httpRoutes) {
      const response = await app.request(route.path, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: route.body,
      });
      expect(route.expectedStatuses, `route ${route.path} returned ${response.status}`).toContain(response.status);
    }

    const modelsRes = await app.request('/v1/models', {
      headers: { authorization: `Bearer ${apiKey.key}` },
    });
    expect(modelsRes.status).toBe(200);
    const codexModelsRes = await app.request('/azure-api.codex/models', {
      headers: { authorization: `Bearer ${apiKey.key}` },
    });
    expect(codexModelsRes.status).toBe(200);

    // Partial/empty plugin registries assemble and run through createApp without casts.
    const emptyPluginsApp = createApp({ plugins: {} });
    const emptyPluginsRes = await emptyPluginsApp.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'missing-model', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(emptyPluginsRes.status).toBe(404);

    for (const wsPath of ['/v1/responses', '/azure-api.codex/responses']) {
      const noUpgrade = await app.request(wsPath, {
        method: 'GET',
        headers: { authorization: `Bearer ${apiKey.key}` },
      });
      expect(noUpgrade.status).toBe(426);
    }

    const wsRuntime = installWorkerWebSocketRuntime();
    const wsBg = createStrictWaitUntil();
    try {
      const executionCtx = {
        waitUntil: wsBg.waitUntil,
        passThroughOnException: () => {},
        props: {},
      } satisfies ExecutionContext;
      const upgraded = await app.fetch(new Request('https://gateway.test/v1/responses', {
        method: 'GET',
        headers: {
          upgrade: 'websocket',
          authorization: `Bearer ${apiKey.key}`,
        },
      }), {}, executionCtx);
      expect(upgraded.status).toBe(101);
      wsRuntime.pairs.at(-1)?.client.close();
      await wsBg.drainAndExpectNoErrors();
    } finally {
      wsRuntime.restore();
    }
    await flushBackground();
  });

  it('runs real createRunUpstreamFetcher -> httpTerminal -> customUpstreamPlugin -> egress -> encode -> servePipelineHttp end-to-end across chat, embeddings, rerank, decision, and alpha-search', async () => {
    const { apiKey, repo } = await setupAppTest();
    await repo.upstreams.deleteAll();

    const customUpstream = buildCustomUpstreamRecord({
      id: 'up_custom_e2e',
      name: 'Custom E2E',
      config: {
        baseUrl: 'https://custom.example.com',
        apiKey: 'sk-upstream-secret',
        ingressHeadersRules: [],
        endpoints: {
          openaiChatCompletions: {},
          openaiEmbeddings: {},
          rerank: {},
          decision: {},
        },
      },
      proxyFallbackList: MOCKED_FETCH_EGRESS,
    });

    await seedCustomUpstreamWithModels(repo, customUpstream, [
      makeCustomModel({ id: 'gpt-chat', kind: 'chat', endpoints: { openaiChatCompletions: {} } }),
      makeCustomModel({ id: 'embed-v1', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }),
      makeCustomModel({
        id: 'rerank-v1',
        kind: 'rerank',
        endpoints: { rerank: {} },
        rerankTarget: { protocol: 'cohere-v2' },
      }),
      makeCustomModel({
        id: 'decide-v1',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'typesafe-systemone' },
      }),
    ]);

    await repo.webSearchConfig.save({
      backend: 'disabled',
      tavily: { apiKey: '' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: {
        enabled: true,
        upstreamId: 'up_custom_e2e',
        model: 'gpt-chat',
      },
    });

    const app = createApp({ imageProcessor: createInMemoryImageProcessor() });
    const seenAuthHeaders: Array<{ readonly path: string; readonly auth: string | undefined; readonly xApiKey: string | undefined }> = [];

    const stubFetch: Fetcher = async (url, init) => {
      const parsed = new URL(url);
      const headerMap = new Map<string, string>();
      for (const [k, v] of new Headers(init?.headers)) {
        headerMap.set(k.toLowerCase(), v);
      }
      seenAuthHeaders.push({
        path: parsed.pathname,
        auth: headerMap.get('authorization'),
        xApiKey: headerMap.get('x-api-key'),
      });

      if (parsed.pathname === '/v1/chat/completions') {
        return sseResponse([
          {
            data: {
              id: 'chatcmpl_e2e',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-chat',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' }, finish_reason: null }],
            },
          },
          {
            data: {
              id: 'chatcmpl_e2e',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-chat',
              choices: [{ index: 0, delta: { content: 'Floway' }, finish_reason: 'stop' }],
            },
          },
          {
            data: {
              id: 'chatcmpl_e2e',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-chat',
              choices: [],
              usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
            },
          },
          { data: '[DONE]' },
        ]);
      }

      if (parsed.pathname === '/v1/embeddings') {
        return jsonResponse({
          object: 'list',
          model: 'embed-v1',
          data: [{ object: 'embedding', index: 0, embedding: [0.25, 0.75] }],
          usage: { prompt_tokens: 4, total_tokens: 4 },
        });
      }

      if (parsed.pathname === '/v2/rerank') {
        return jsonResponse({
          id: 'rr_e2e',
          results: [{ index: 1, relevance_score: 0.91 }, { index: 0, relevance_score: 0.12 }],
          meta: { billed_units: { search_units: 1 } },
        });
      }

      if (parsed.pathname === '/v1/systemone') {
        return jsonResponse({
          model: 'decide-v1',
          answers: {
            team: {
              type: 'choice',
              choice: 'engineering',
              confidence: 0.99,
              probabilities: { billing: 0.01, engineering: 0.99 },
            },
          },
          usage: { input_tokens: 6, output_tokens: 1 },
        });
      }

      if (parsed.pathname === '/v1/alpha/search') {
        return jsonResponse({ output: 'alpha search answer from upstream' });
      }

      throw new Error(`Unexpected upstream fetch: ${url}`);
    };

    await withStubbedFetcher(stubFetch, async () => {
      // 1. Streaming chat
      const streamRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey.key,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-chat',
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: 'user', content: 'Say hello' }],
        }),
      });
      expect(streamRes.status).toBe(200);
      const sseText = await streamRes.text();
      expect(sseText).toContain('Hello ');
      expect(sseText).toContain('Floway');
      expect(sseText).toContain('data: [DONE]');

      // 2. Non-streaming chat (collected by encode stage)
      const jsonChatRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-chat',
          stream: false,
          messages: [{ role: 'user', content: 'Say hello' }],
        }),
      });
      expect(jsonChatRes.status).toBe(200);
      const chatBody = await jsonChatRes.json() as {
        choices: Array<{ message: { content: string } }>;
        usage: { prompt_tokens: number; completion_tokens: number };
      };
      expect(chatBody.choices[0]?.message.content).toBe('Hello Floway');
      expect(chatBody.usage.prompt_tokens).toBe(12);
      expect(chatBody.usage.completion_tokens).toBe(5);

      // 3. Embeddings
      const embedRes = await app.request('/v1/embeddings', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'embed-v1', input: 'hello world' }),
      });
      expect(embedRes.status).toBe(200);
      const embedBody = await embedRes.json() as { data: Array<{ embedding: number[] }> };
      expect(embedBody.data[0]?.embedding).toEqual([0.25, 0.75]);

      // 4. Rerank (cross-dialect jina-v1 ingress -> cohere-v2 upstream)
      const rerankRes = await app.request('/jina/v1/rerank', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'rerank-v1',
          query: 'best match',
          documents: ['cold', 'hot'],
        }),
      });
      expect(rerankRes.status).toBe(200);
      const rerankBody = await rerankRes.json() as { results: Array<{ index: number; relevance_score: number }> };
      expect(rerankBody.results[0]?.index).toBe(1);

      // 5. Decision
      const decisionRes = await app.request('/v1/systemone', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'decide-v1',
          state: 'The API returns 500 on every call.',
          questions: {
            team: {
              type: 'choice',
              instructions: 'Which team?',
              criteria: { billing: 'Charges', engineering: 'Bugs' },
            },
          },
        }),
      });
      expect(decisionRes.status).toBe(200);
      const decisionBody = await decisionRes.json() as { answers: { team: { choice: string } } };
      expect(decisionBody.answers.team.choice).toBe('engineering');

      // 6. Alpha search passthrough
      const alphaRes = await app.request('/v1/alpha/search', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ commands: { search: [{ query: 'floway' }] } }),
      });
      expect(alphaRes.status).toBe(200);
      const alphaBody = await alphaRes.json() as { output: string };
      expect(alphaBody.output).toBe('alpha search answer from upstream');
    });

    await flushBackground();

    // Every upstream dial stripped client auth headers and used the provider key.
    expect(seenAuthHeaders.length).toBe(6);
    for (const entry of seenAuthHeaders) {
      expect(entry.auth).toBe('Bearer sk-upstream-secret');
      expect(entry.xApiKey).toBeUndefined();
    }

    const usageRows = await repo.usage.listAll();
    const chatUsage = usageRows.find(row => row.model === 'gpt-chat');
    expect(chatUsage?.requests).toBe(2);
    expect(tokenCountsFromUsage(chatUsage!).input).toBe(24);
    expect(tokenCountsFromUsage(chatUsage!).output).toBe(10);
    expect(usageRows.find(row => row.model === 'embed-v1')?.requests).toBe(1);
    expect(usageRows.find(row => row.model === 'rerank-v1')?.requests).toBe(1);
    expect(usageRows.find(row => row.model === 'decide-v1')?.requests).toBe(1);
    // Non-billable alphaSearch must never record a usage row.
    expect(usageRows.reduce((sum, row) => sum + row.requests, 0)).toBe(5);

    const perfRows = await repo.performance.listAll();
    expect(perfRows.find(row => row.operation === 'chat')?.ttftSamplesOk).toBe(2);
    expect(perfRows.find(row => row.operation === 'embeddings')?.neutral).toBe(1);
    expect(perfRows.find(row => row.operation === 'rerank')?.neutral).toBe(1);
    expect(perfRows.find(row => row.operation === 'decision')?.neutral).toBe(1);
  });

  it('aborts an active upstream HTTP request before returning panicResponse on a pre-header stage panic', async () => {
    const { apiKey, repo } = await setupAppTest();
    await repo.upstreams.deleteAll();
    await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
    const dumps = installDumpStubs(initDumpStore, initDumpBroker);

    const customUpstream = buildCustomUpstreamRecord({
      id: 'up_panic_pre_header',
      name: 'Panic Pre-Header',
      proxyFallbackList: MOCKED_FETCH_EGRESS,
    });
    await seedCustomUpstreamWithModels(repo, customUpstream, [
      makeCustomModel({ id: 'gpt-panic', kind: 'chat', endpoints: { openaiChatCompletions: {} } }),
    ]);

    let resolveFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { resolveFetchStarted = resolve; });
    let capturedUpstreamSignal: AbortSignal | undefined;

    const space = upstreamOperationFacts<'openaiChatCompletions'>();
    const panicWhileDialActiveStage = space.defineStage({
      name: 'test:panic-while-dial-active',
      through: {
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            model: required<UpstreamModel>(),
            payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
          },
          provides: {
            'http.url': required<string>(),
            'http.method': required<string>(),
            'http.body': required<Uint8Array | null>(),
          },
        },
        response: {
          needs: {
            'http.result': required<HttpTransportResult>(),
          },
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          },
          consumes: ['http.result'],
        },
      },
      execute: async (facts, scope) => {
        const pendingDial = scope.next({
          ...facts,
          'http.url': 'https://custom.example.com/v1/chat/completions',
          'http.method': 'POST',
          'http.body': new TextEncoder().encode(JSON.stringify({ model: 'gpt-panic', messages: [] })),
        });
        void pendingDial.catch(() => undefined);
        await fetchStarted;
        throw new Error('pre-header stage crash while upstream fetch is active');
      },
    });

    const panickingCustomPlugin: UpstreamPlugin = {
      ...customUpstreamPlugin,
      pipelines: {
        ...customUpstreamPlugin.pipelines,
        openaiChatCompletions: space.compose('test:custom-pre-header-panic', {
          entry: upstreamEntrySlots<'openaiChatCompletions'>(),
          exit: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          },
          stages: [panicWhileDialActiveStage],
          ending: httpTerminal,
        }),
      },
    };

    const app = createApp({
      plugins: {
        ...upstreamPluginsByKind,
        custom: panickingCustomPlugin,
      },
      imageProcessor: createInMemoryImageProcessor(),
    });

    const stubFetch: Fetcher = (_url, init) => {
      capturedUpstreamSignal = init?.signal ?? undefined;
      resolveFetchStarted();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
    };

    let response!: Response;
    await withStubbedFetcher(stubFetch, async () => {
      response = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-panic',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
    });

    expect(capturedUpstreamSignal?.aborted).toBe(true);
    expect(response.status).toBe(500);
    const errorBody = await response.json() as {
      error: { message: string; provider_specific_fields?: { stack?: string } };
    };
    expect(errorBody.error.message).toContain('pre-header stage crash while upstream fetch is active');
    expect(typeof errorBody.error.provider_specific_fields?.stack).toBe('string');

    await flushBackground();
    expect(dumps.stored).toHaveLength(1);
    expect(dumps.stored[0]?.record.meta.error?.kind).toBe('failed');
  });

  it('retains observed usage on mid-stream client abort while excluding the aborted call from performance and not blaming upstream in dump metadata', async () => {
    const { apiKey, repo } = await setupAppTest();
    await repo.upstreams.deleteAll();
    await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
    const dumps = installDumpStubs(initDumpStore, initDumpBroker);

    const customUpstream = buildCustomUpstreamRecord({
      id: 'up_mid_abort',
      name: 'Mid Abort Provider',
      proxyFallbackList: MOCKED_FETCH_EGRESS,
    });
    await seedCustomUpstreamWithModels(repo, customUpstream, [
      makeCustomModel({ id: 'gpt-abort', kind: 'chat', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const app = createApp({ imageProcessor: createInMemoryImageProcessor() });
    let capturedUpstreamSignal: AbortSignal | undefined;
    const encoder = new TextEncoder();

    const stubFetch: Fetcher = async (_url, init) => {
      capturedUpstreamSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({
              id: 'chatcmpl_abort',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-abort',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }],
            })}\n\n`
            + `data: ${JSON.stringify({
              id: 'chatcmpl_abort',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-abort',
              choices: [],
              usage: { prompt_tokens: 17, completion_tokens: 9, total_tokens: 26 },
            })}\n\n`,
          ));
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Upstream aborted', 'AbortError'));
          }, { once: true });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const clientAbort = new AbortController();
    await withStubbedFetcher(stubFetch, async () => {
      const response = await app.fetch(new Request('https://gateway.test/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-abort',
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: 'user', content: 'Stream until I cancel' }],
        }),
        signal: clientAbort.signal,
      }));
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let seenText = '';
      while (!seenText.includes('"completion_tokens":9')) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        seenText += decoder.decode(chunk.value, { stream: true });
      }
      clientAbort.abort('client navigated away');
      await reader.cancel('client navigated away');
    });

    await flushBackground();
    await vi.waitFor(() => expect(dumps.stored).toHaveLength(1));

    expect(capturedUpstreamSignal?.aborted).toBe(true);

    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.requests).toBe(1);
    expect(tokenCountsFromUsage(usageRows[0]!).input).toBe(17);
    expect(tokenCountsFromUsage(usageRows[0]!).output).toBe(9);

    expect(await repo.performance.listAll()).toEqual([]);
    expect(dumps.stored[0]?.record.meta.error).toEqual({ kind: 'failed', reason: 'client navigated away' });
  });

  it('isolates dump capture.exchanges from auxiliary token exchanges, detached probes, and scope.run sub-requests while sharing proxy catalog resolution', async () => {
    const { apiKey: rawApiKey, repo } = await setupAppTest();
    const apiKey = { ...rawApiKey, dumpRetentionSeconds: 3600 };
    await repo.apiKeys.save(apiKey);
    const dumps = installDumpStubs(initDumpStore, initDumpBroker);

    // 1. Verify shared per-run proxy catalog resolution and HttpCapture isolation
    // across parent data-plane calls, auxiliary token exchanges, detached probes,
    // and isolated scope.run sub-request services.
    await repo.proxies.save({
      id: 'proxy_shared',
      name: 'Shared Test Proxy',
      url: 'http://127.0.0.1:8888',
      dialTimeoutSeconds: 5,
    });
    const listProxiesSpy = vi.spyOn(repo.proxies, 'list');
    const proxiedCalls: string[] = [];
    const proxiedUpstream = toUpstreamSnapshot(buildCustomUpstreamRecord({
      id: 'up_proxied_shared',
      proxyFallbackList: [{ id: 'proxy_shared' }],
    }));

    const isolatedDump = openDumpAccumulator({
      apiKey,
      method: 'POST',
      path: '/v1/responses',
      headers: [],
      requestBody: new Uint8Array(),
      startedAt: Date.now(),
      repo,
    })!;
    const runFetchers = createRunUpstreamFetcher({
      repo,
      runtimeLocation: 'TEST',
      capture: isolatedDump.http,
      runProxied: async (_proxy, target, req) => {
        proxiedCalls.push(`https://${target.host}${req.path}`);
        return jsonResponse({ ok: true });
      },
    });
    const parentServices = createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins: upstreamPluginsByKind,
      serverSecret: apiKey.serverSecret,
      dump: isolatedDump,
      fetcher: runFetchers.fetcher,
      unwrappedFetcher: runFetchers.unwrappedFetcher,
      imageProcessor: createInMemoryImageProcessor(),
    });
    const subServices = createSubRequestServices(parentServices);

    const parentFetcher = await parentServices.fetcher(proxiedUpstream);
    await parentFetcher('https://custom.example.com/v1/responses', { method: 'POST' });

    const auxFetcher = await parentServices.fetcher(proxiedUpstream, { purpose: 'auxiliary' });
    await auxFetcher('https://auth.example.com/oauth/token', { method: 'POST' });

    const detachedProbeFetcher = await parentServices.fetcher(proxiedUpstream, { purpose: 'auxiliary' });
    await detachedProbeFetcher('https://probe.example.com/quota', { method: 'GET' });

    const subRequestFetcher = await subServices.fetcher(proxiedUpstream);
    await subRequestFetcher('https://custom.example.com/v1/alpha/search', { method: 'POST' });

    expect(subServices.dump).toBeUndefined();
    expect(listProxiesSpy).toHaveBeenCalledTimes(1);
    expect(proxiedCalls).toEqual([
      'https://custom.example.com/v1/responses',
      'https://auth.example.com/oauth/token',
      'https://probe.example.com/quota',
      'https://custom.example.com/v1/alpha/search',
    ]);
    expect(isolatedDump.http.exchanges).toHaveLength(1);
    expect(isolatedDump.http.exchanges[0]?.request.url).toBe('https://custom.example.com/v1/responses');
    listProxiesSpy.mockRestore();

    // 2. End-to-end through createApp: Copilot performs a real auxiliary token
    // exchange (/copilot_internal/v2/token) and hosted web_search launches a real
    // scope.run(alphaSearch) sub-request; only the parent /responses exchanges
    // land in dump.capture.exchanges.
    const customSearchUpstream = buildCustomUpstreamRecord({
      id: 'up_search_sub',
      name: 'Search Sub',
      proxyFallbackList: MOCKED_FETCH_EGRESS,
    });
    await seedCustomUpstreamWithModels(repo, customSearchUpstream, [
      makeCustomModel({ id: 'search-model', kind: 'chat', endpoints: { openaiResponses: {} } }),
    ]);
    await repo.webSearchConfig.save({
      backend: 'disabled',
      tavily: { apiKey: '' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: {
        enabled: true,
        upstreamId: 'up_search_sub',
        model: 'search-model',
      },
    });

    const copilotUpstream = (await repo.upstreams.getById('up_copilot'))!;
    await saveUpstreamForTest(repo.upstreams, {
      ...copilotUpstream,
      flagOverrides: { 'openai-responses-web-search-shim': true },
    });

    const app = createApp({ imageProcessor: createInMemoryImageProcessor() });
    const allFetchedPaths: string[] = [];
    let responsesRound = 0;

    const stubFetch: Fetcher = async (url, init) => {
      const parsed = new URL(url);
      allFetchedPaths.push(parsed.pathname);

      if (parsed.hostname === 'update.code.visualstudio.com') {
        return jsonResponse(['1.110.1']);
      }
      if (parsed.pathname === '/copilot_internal/v2/token') {
        return jsonResponse({
          token: 'copilot-session-token',
          expires_at: 4_102_444_800,
          refresh_in: 3600,
          endpoints: { api: 'https://api.individual.githubcopilot.com' },
        });
      }
      if (parsed.hostname === 'api.individual.githubcopilot.com' && parsed.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'gpt-5-copilot', supported_endpoints: ['/responses'] }]));
      }
      if (parsed.hostname === 'custom.example.com' && parsed.pathname === '/v1/models') {
        return jsonResponse({ object: 'list', data: [{ id: 'search-model' }] });
      }
      if (parsed.hostname === 'api.individual.githubcopilot.com' && parsed.pathname === '/responses') {
        responsesRound += 1;
        if (responsesRound === 1) {
          const sentBody = JSON.parse(new TextDecoder().decode(init.body as Uint8Array)) as {
            tools?: Array<{ type?: string; name?: string }>;
          };
          const shimToolName = sentBody.tools?.find(tool => tool.type === 'function')?.name ?? 'web_search';
          return sseOpenAIResponsesResponse({
            id: 'resp_round_1',
            object: 'response',
            model: 'gpt-5-copilot',
            status: 'completed',
            output: [{
              id: 'fc_web_search_1',
              type: 'function_call',
              call_id: 'call_ws_1',
              name: shimToolName,
              arguments: JSON.stringify({ search_query: [{ q: 'floway pipeline' }] }),
              status: 'completed',
            }],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          });
        }
        return sseOpenAIResponsesResponse({
          id: 'resp_round_2',
          object: 'response',
          model: 'gpt-5-copilot',
          status: 'completed',
          output: [{
            id: 'msg_round_2',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Found via isolated search', annotations: [] }],
          }],
          usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 },
        });
      }
      if (parsed.hostname === 'custom.example.com' && parsed.pathname === '/v1/alpha/search') {
        return jsonResponse({ output: 'search results for floway pipeline' });
      }
      throw new Error(`Unexpected upstream fetch: ${url}`);
    };

    await withStubbedFetcher(stubFetch, async () => {
      await warmModelsForTest();
      // Clear both in-process and persisted Copilot session tokens so the live
      // request performs a real auxiliary /copilot_internal/v2/token exchange.
      clearInProcessCopilotTokenCache();
      await repo.upstreams.saveState(copilotUpstream.id, () => null);
      allFetchedPaths.length = 0;

      const response = await app.request('/v1/responses', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-5-copilot',
          stream: false,
          store: false,
          tools: [{ type: 'web_search' }],
          input: 'Search for floway pipeline',
        }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as {
        output: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
      };
      const message = body.output.find(item => item.type === 'message');
      expect(message?.content?.[0]?.text).toBe('Found via isolated search');
    });

    await flushBackground();
    await vi.waitFor(() => expect(dumps.stored).toHaveLength(1));

    // Auxiliary Copilot token exchange and hosted alpha-search sub-request ran...
    expect(allFetchedPaths).toContain('/copilot_internal/v2/token');
    expect(allFetchedPaths).toContain('/v1/alpha/search');

    // ...yet ONLY the parent data-plane /responses exchanges were recorded in capture.exchanges.
    const exchangeUrls = dumps.stored[0]!.record.capture?.exchanges.map(exchange => new URL(exchange.request.url).pathname) ?? [];
    expect(exchangeUrls.length).toBeGreaterThanOrEqual(2);
    expect(exchangeUrls.every(pathname => pathname === '/responses')).toBe(true);
    expect(exchangeUrls).not.toContain('/copilot_internal/v2/token');
    expect(exchangeUrls).not.toContain('/v1/alpha/search');
  });

  it('routes detached kimi-code usage and account probes through the configured proxy with one proxy-catalog query and zero dump exchange pollution', async () => {
    const { apiKey: rawApiKey, repo } = await setupAppTest();
    await repo.upstreams.deleteAll();
    const apiKey = { ...rawApiKey, dumpRetentionSeconds: 3600 };
    await repo.apiKeys.save(apiKey);
    const dumps = installDumpStubs(initDumpStore, initDumpBroker);

    await repo.proxies.save({
      id: 'proxy_kimi_e2e',
      name: 'Kimi E2E Proxy',
      url: 'http://proxy.test:8888',
      dialTimeoutSeconds: 5,
    });

    const kimiUpstream: UpstreamRecord = {
      id: 'up_kimi_e2e',
      kind: 'kimi-code',
      name: 'Kimi Code E2E',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      config: { region: 'china', apiKey: 'sk-kimi-e2e' },
      state: null,
      flagOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [{ id: 'proxy_kimi_e2e' }],
      modelPrefix: null,
      hue: 210,
    };
    const kimiModel: UpstreamModel = {
      id: 'kimi-for-coding',
      upstreamModelId: 'kimi-for-coding',
      limits: { max_context_window_tokens: 128_000, max_output_tokens: 16_384 },
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
      upstreamData: { standardModelId: 'kimi-for-coding' },
    };
    await seedCustomUpstreamWithModels(repo, kimiUpstream, [kimiModel]);

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const proxiedRequests: Array<{
      readonly proxyHost: string;
      readonly proxyPort: number;
      readonly connectTarget: string;
      readonly method: string;
      readonly path: string;
    }> = [];

    const appendBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
      const merged = new Uint8Array(a.byteLength + b.byteLength);
      merged.set(a, 0);
      merged.set(b, a.byteLength);
      return merged;
    };
    const findHeaderEnd = (buf: Uint8Array): number => {
      for (let i = 0; i + 3 < buf.byteLength; i++) {
        if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
      }
      return -1;
    };

    const socketDial: SocketDial = {
      connect: async (proxyHost, proxyPort) => {
        let rxController!: ReadableStreamDefaultController<Uint8Array>;
        let closed = false;
        const closeReadable = () => {
          if (closed) return;
          closed = true;
          try { rxController.close(); } catch { /* already closed */ }
        };
        const readable = new ReadableStream<Uint8Array>({
          start(controller) { rxController = controller; },
        });
        let phase: 'connect' | 'http' | 'done' = 'connect';
        let connectTarget = '';
        let txBuf: Uint8Array = new Uint8Array(0);

        const processBuffer = () => {
          if (phase === 'connect') {
            const headEnd = findHeaderEnd(txBuf);
            if (headEnd < 0) return;
            const head = decoder.decode(txBuf.subarray(0, headEnd));
            const firstLine = head.split('\r\n')[0] ?? '';
            const match = /^CONNECT\s+(\S+)\s+HTTP\/1\.1$/i.exec(firstLine);
            if (!match) {
              rxController.error(new Error(`Unexpected proxy request line: ${firstLine}`));
              return;
            }
            connectTarget = match[1]!;
            txBuf = txBuf.subarray(headEnd + 4);
            rxController.enqueue(encoder.encode('HTTP/1.1 200 Connection Established\r\n\r\n'));
            phase = 'http';
          }
          if (phase === 'http') {
            const headEnd = findHeaderEnd(txBuf);
            if (headEnd < 0) return;
            const headText = decoder.decode(txBuf.subarray(0, headEnd));
            const lines = headText.split('\r\n');
            const reqMatch = /^([A-Z]+)\s+(\S+)\s+HTTP\/1\.1$/i.exec(lines[0] ?? '');
            if (!reqMatch) {
              rxController.error(new Error(`Unexpected HTTP request line: ${lines[0] ?? ''}`));
              return;
            }
            let contentLength = 0;
            let chunked = false;
            for (const line of lines.slice(1)) {
              const colon = line.indexOf(':');
              if (colon < 0) continue;
              const name = line.slice(0, colon).trim().toLowerCase();
              const value = line.slice(colon + 1).trim();
              if (name === 'content-length') contentLength = Number.parseInt(value, 10) || 0;
              if (name === 'transfer-encoding' && value.toLowerCase().includes('chunked')) chunked = true;
            }
            const bodySlice = txBuf.subarray(headEnd + 4);
            if (chunked) {
              if (!decoder.decode(bodySlice).includes('0\r\n\r\n')) return;
            } else if (bodySlice.byteLength < contentLength) {
              return;
            }

            const method = reqMatch[1]!.toUpperCase();
            const path = reqMatch[2]!;
            proxiedRequests.push({ proxyHost, proxyPort, connectTarget, method, path });
            phase = 'done';

            let contentType = 'application/json';
            let responseBody: string;
            if (method === 'POST' && path === '/coding/v1/chat/completions') {
              contentType = 'text/event-stream; charset=utf-8';
              responseBody = `data: ${JSON.stringify({
                id: 'chatcmpl_kimi_proxied',
                object: 'chat.completion.chunk',
                created: 1_700_000_000,
                model: 'kimi-for-coding',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello via Kimi proxy' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
              })}\n\ndata: [DONE]\n\n`;
            } else if (method === 'GET' && path === '/coding/v1/usages') {
              responseBody = JSON.stringify({
                usages: {
                  limit_5h: { used_ratio: 0.12, reset_time: '2026-12-03T00:00:00Z' },
                  limit_month_total: { used_ratio: 0.25, reset_time: '2026-12-31T00:00:00Z' },
                  limit_month_code: { used_ratio: 0.15 },
                },
              });
            } else if (method === 'GET' && path === '/coding/v1/me') {
              responseBody = JSON.stringify({
                user_id: 'kimi-user-e2e',
                nickname: 'Kimi Proxy Tester',
                status: 'active',
                region: 'china',
                user_level: 2,
                user_level_name: 'pro',
                domain: 1,
                domain_name: 'kimi',
              });
            } else {
              rxController.error(new Error(`Unexpected tunneled request: ${method} ${path}`));
              return;
            }
            const bodyBytes = encoder.encode(responseBody);
            const rawResp = `HTTP/1.1 200 OK\r\nContent-Type: ${contentType}\r\nContent-Length: ${bodyBytes.byteLength}\r\nConnection: close\r\n\r\n`;
            rxController.enqueue(appendBytes(encoder.encode(rawResp), bodyBytes));
            closeReadable();
          }
        };

        const writable = new WritableStream<Uint8Array>({
          write(chunk) {
            txBuf = appendBytes(txBuf, chunk);
            processBuffer();
          },
        });
        return { readable, writable, close: async () => { closeReadable(); } };
      },
      startTls: async transport => transport,
    };

    const listProxiesSpy = vi.spyOn(repo.proxies, 'list');
    initSocketDial(socketDial);
    try {
      const app = createApp({ imageProcessor: createInMemoryImageProcessor() });
      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'kimi-for-coding',
          stream: false,
          messages: [{ role: 'user', content: 'Hello Kimi' }],
        }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const body = await res.json() as { choices: Array<{ message: { content: string } }> };
      expect(body.choices[0]?.message.content).toBe('Hello via Kimi proxy');

      await flushBackground();
      await vi.waitFor(() => expect(dumps.stored).toHaveLength(1));
    } finally {
      resetSocketDialForTesting();
    }

    expect(listProxiesSpy).toHaveBeenCalledTimes(1);
    listProxiesSpy.mockRestore();

    // Parent chat call + detached /usages and /me probes all traversed proxy.test:8888 via HTTP CONNECT.
    expect(proxiedRequests.every(r => r.proxyHost === 'proxy.test' && r.proxyPort === 8888 && r.connectTarget === 'api.kimi.com:443')).toBe(true);
    expect(proxiedRequests.map(r => r.path).sort()).toEqual([
      '/coding/v1/chat/completions',
      '/coding/v1/me',
      '/coding/v1/usages',
    ]);

    // Detached probes persisted clean state observations without leaking into dump capture.exchanges.
    const storedUpstream = (await repo.upstreams.getById('up_kimi_e2e'))!;
    expect(storedUpstream.state).toMatchObject({
      usageProbe: { error: null, observation: { data: expect.any(Object) } },
      accountProbe: { error: null, observation: { data: { userId: 'kimi-user-e2e' } } },
    });

    const exchangeUrls = dumps.stored[0]!.record.capture?.exchanges.map(exchange => new URL(exchange.request.url).pathname) ?? [];
    expect(exchangeUrls).toEqual(['/coding/v1/chat/completions']);
  });

  it('isolates anthropic-beta and Floway auth headers on native vs translated custom upstreams while honoring ingressHeadersRules', async () => {
    const { apiKey, repo } = await setupAppTest();
    await repo.upstreams.deleteAll();

    const nativeAnthropicUpstream = buildCustomUpstreamRecord({
      id: 'up_custom_anth_native',
      name: 'Custom Anthropic Native',
      config: {
        baseUrl: 'https://anth-native.example.com',
        apiKey: 'sk-upstream-anth',
        endpoints: { anthropicMessages: {} },
        ingressHeadersRules: [
          { key: 'x-custom-keep', value: null },
          { key: 'x-injected-rule', value: 'native-val' },
        ],
      },
      proxyFallbackList: MOCKED_FETCH_EGRESS,
    });
    const translatedOpenAIUpstream = buildCustomUpstreamRecord({
      id: 'up_custom_oai_translated',
      name: 'Custom OpenAI Translated',
      config: {
        baseUrl: 'https://oai-translated.example.com',
        apiKey: 'sk-upstream-oai',
        endpoints: { openaiChatCompletions: {} },
        ingressHeadersRules: [
          { key: 'x-custom-keep', value: null },
          { key: 'x-injected-rule', value: 'translated-val' },
        ],
      },
      proxyFallbackList: MOCKED_FETCH_EGRESS,
    });

    await seedCustomUpstreamWithModels(repo, nativeAnthropicUpstream, [
      makeCustomModel({ id: 'claude-native', kind: 'chat', endpoints: { anthropicMessages: {} } }),
    ]);
    await seedCustomUpstreamWithModels(repo, translatedOpenAIUpstream, [
      makeCustomModel({ id: 'gpt-translated', kind: 'chat', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const capturedHeadersByHost = new Map<string, Headers>();
    const stubFetch: Fetcher = async (url, init) => {
      const parsed = new URL(url);
      capturedHeadersByHost.set(parsed.hostname, new Headers(init?.headers));
      if (parsed.hostname === 'anth-native.example.com') {
        const sse = [
          'event: message_start',
          `data: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: 'msg_native_hdr',
              type: 'message',
              role: 'assistant',
              model: 'claude-native',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 5, output_tokens: 0 },
            },
          })}`,
          '',
          'event: content_block_start',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          '',
          'event: content_block_delta',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"native ok"}}',
          '',
          'event: content_block_stop',
          'data: {"type":"content_block_stop","index":0}',
          '',
          'event: message_delta',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}',
          '',
          'event: message_stop',
          'data: {"type":"message_stop"}',
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
      }
      if (parsed.hostname === 'oai-translated.example.com') {
        return sseResponse([
          {
            data: {
              id: 'chatcmpl_translated_hdr',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-translated',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'translated ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 },
            },
          },
          { data: '[DONE]' },
        ]);
      }
      throw new Error(`Unexpected upstream URL: ${url}`);
    };

    const app = createApp({ imageProcessor: createInMemoryImageProcessor() });
    await withStubbedFetcher(stubFetch, async () => {
      const commonHeaders = {
        'content-type': 'application/json',
        'x-api-key': apiKey.key,
        authorization: `Bearer ${apiKey.key}`,
        'anthropic-beta': 'prompt-caching-2024-07-31,interleaved-thinking-2025-05-14',
        'x-custom-keep': 'pass-me',
        'x-custom-drop': 'drop-me',
      };

      const nativeRes = await app.request('/v1/messages', {
        method: 'POST',
        headers: commonHeaders,
        body: JSON.stringify({
          model: 'claude-native',
          max_tokens: 32,
          stream: false,
          messages: [{ role: 'user', content: 'hello native' }],
        }),
      });
      expect(nativeRes.status, await nativeRes.clone().text()).toBe(200);

      const translatedRes = await app.request('/v1/messages', {
        method: 'POST',
        headers: commonHeaders,
        body: JSON.stringify({
          model: 'gpt-translated',
          max_tokens: 32,
          stream: false,
          messages: [{ role: 'user', content: 'hello translated' }],
        }),
      });
      expect(translatedRes.status, await translatedRes.clone().text()).toBe(200);
    });
    await flushBackground();

    const nativeWireHeaders = capturedHeadersByHost.get('anth-native.example.com')!;
    expect(nativeWireHeaders.get('anthropic-beta')).toBe('prompt-caching-2024-07-31,interleaved-thinking-2025-05-14');
    expect(nativeWireHeaders.get('x-api-key')).toBe('sk-upstream-anth');
    expect(nativeWireHeaders.get('authorization')).toBeNull();
    expect(nativeWireHeaders.get('x-custom-keep')).toBe('pass-me');
    expect(nativeWireHeaders.get('x-injected-rule')).toBe('native-val');
    expect(nativeWireHeaders.get('x-custom-drop')).toBeNull();

    const translatedWireHeaders = capturedHeadersByHost.get('oai-translated.example.com')!;
    expect(translatedWireHeaders.get('anthropic-beta')).toBeNull();
    expect(translatedWireHeaders.get('x-api-key')).toBeNull();
    expect(translatedWireHeaders.get('authorization')).toBe('Bearer sk-upstream-oai');
    expect(translatedWireHeaders.get('x-custom-keep')).toBe('pass-me');
    expect(translatedWireHeaders.get('x-injected-rule')).toBe('translated-val');
    expect(translatedWireHeaders.get('x-custom-drop')).toBeNull();
  });
});

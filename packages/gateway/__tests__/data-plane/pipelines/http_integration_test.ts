import type { ExecutionContext } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../../../src/app.ts';
import {
  createGatewayServices,
  createSubRequestServices,
} from '../../../src/data-plane/pipelines/common/services.ts';
import { createDataPlaneHttpEntry } from '../../../src/data-plane/pipelines/http.ts';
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
    const httpEntry = createDataPlaneHttpEntry(upstreamPluginsByKind);
    const services = createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins: upstreamPluginsByKind,
      serverSecret: apiKey.serverSecret,
      imageProcessor: createInMemoryImageProcessor(),
    });
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => { void work.catch(() => undefined); },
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
    try {
      const executionCtx = {
        waitUntil: () => {},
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
    expect(dumps.stored[0]?.record.meta.error?.kind).not.toBe('upstream');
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
});

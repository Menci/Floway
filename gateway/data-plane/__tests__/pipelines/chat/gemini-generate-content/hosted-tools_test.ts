import { describe, expect, it, vi } from 'vitest';

import {
  serializeBufferedHttpResponseBody,
  type CompiledGatewayHttpRoute,
  type GatewayServices,
} from '../../../../src/pipelines/common/index.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestUpstreamModel,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import type { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type {
  LocalWebSearchService,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchConfig,
} from '@floway-dev/gateway-web-search';
import {
  createHostScope,
  createStream,
  ok,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  serializeSseFrame,
  type HttpRequestBody,
  type TextValue,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentResult,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  operationOk,
  type OperationStreamError,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const textDecoder = new TextDecoder();
const jsonBody = (value: unknown): HttpRequestBody => ({ kind: 'json', value });

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_gem_hosted',
  kind: 'custom',
  name: 'Gemini Hosted Tools Test',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 160,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const seedUpstream = async (
  repo: InMemoryRepo,
  record: UpstreamRecord,
  models: readonly ReturnType<typeof makeTestUpstreamModel>[],
): Promise<void> => {
  await saveUpstreamForTest(repo.upstreams, record);
  const stored = (await repo.upstreams.getById(record.id))!;
  await repo.upstreams.publishModelsRefresh({
    id: record.id,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: models.map(model => ({ source: 'auto' as const, model })),
  });
};

const makeWebSearchConfig = (overrides: Partial<WebSearchConfig> = {}): WebSearchConfig => ({
  backend: 'tavily',
  tavily: { apiKey: 'tvly-test' },
  microsoftWebIq: { apiKey: '' },
  jina: { apiKey: '' },
  passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  ...overrides,
});

type ConfiguredWebSearchBackend = Awaited<ReturnType<LocalWebSearchService['resolveBackend']>>;
type WebSearchFetchPageRequest = Parameters<LocalWebSearchService['fetchPage']>[0]['request'];
type WebSearchFetchPageResult = Awaited<ReturnType<LocalWebSearchService['fetchPage']>>;

const makeLocalWebSearchStub = (opts: {
  readonly config?: WebSearchConfig;
  readonly resolved?: ConfiguredWebSearchBackend;
  readonly search?: (req: WebSearchBackendRequest) => Promise<WebSearchBackendResult>;
  readonly fetchPage?: (req: WebSearchFetchPageRequest) => Promise<WebSearchFetchPageResult>;
}): LocalWebSearchService => {
  const searchFn = opts.search ?? (async () => ({ type: 'ok' as const, results: [] }));
  const fetchPageFn = opts.fetchPage ?? (async () => ({ type: 'ok' as const, pages: [], failures: [] }));
  const impl = { search: searchFn, fetchPage: fetchPageFn };
  const resolved: ConfiguredWebSearchBackend = opts.resolved ?? {
    type: 'enabled',
    backend: 'tavily',
    impl,
  };
  const config = opts.config ?? makeWebSearchConfig();
  return {
    loadConfig: async () => config,
    resolveBackend: async () => resolved,
    search: async ({ request }) => await searchFn(request),
    fetchPage: async ({ request }) => await fetchPageFn(request),
    createSession: () => {
      throw new Error('createSession not expected');
    },
  };
};

const runHttpEntry = async (
  compiled: CompiledGatewayHttpRoute,
  services: GatewayServices,
  request: {
    readonly url: string;
    readonly headers?: HttpHeaders;
    readonly body: HttpRequestBody;
    readonly signal?: AbortSignal;
  },
) => {
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: request.signal ?? new AbortController().signal,
    waitUntil: p => { bg.push(p); },
  });
  const call = host.run(compiled.entry, {
    'inbound.http.url': request.url,
    'inbound.http.method': 'POST',
    'inbound.http.headers': request.headers ?? [['content-type', 'application/json']],
    'inbound.http.body': request.body,
  }, services);

  const res = await call;
  let bodyText: string;
  const { head, body } = res['inbound.http.response'];
  if (body.kind === 'sse') {
    const parts: string[] = [];
    for await (const item of host.open(body.stream)) {
      if (item.ok) parts.push(serializeSseFrame(item.value));
    }
    bodyText = parts.join('');
  } else {
    bodyText = textDecoder.decode(serializeBufferedHttpResponseBody(body) ?? new Uint8Array(0));
  }
  host.cancel(call);
  host.close();
  await Promise.allSettled(bg);
  return { status: head.status, headers: head.headers, bodyText };
};

describe('chat/gemini-generate-content hosted-tool shims', () => {
  it('shims googleSearch across a multi-turn ReAct loop with groundingMetadata, parts[0].text, and summed usage', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const searchCalls: WebSearchBackendRequest[] = [];
    const services: GatewayServices = {
      ...env.services,
      localWebSearch: makeLocalWebSearchStub({
        search: async req => {
          searchCalls.push(req);
          return {
            type: 'ok',
            results: [
              {
                source: 'https://example.com/a',
                title: 'Example A',
                content: [{ type: 'text', text: 'Tokyo weather is 22C sunny.' }],
              },
              {
                source: 'https://example.com/b',
                title: 'Example B',
                content: [{ type: 'text', text: 'Light breeze expected.' }],
              },
            ],
          };
        },
      }),
    };

    const observedPayloads: OpenAIChatCompletionsPayloadEx<TextValue>[] = [];
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (req, scope) => {
          observedPayloads.push(req.payload);
          const turn = observedPayloads.length;
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            if (turn === 1) {
              // Emit hidden reasoning before calling google_search; must never land at parts[0].
              yield ok({
                id: 'chatcmpl_1',
                object: 'chat.completion.chunk' as const,
                created: 1,
                model: 'deepseek-v4.1-flash',
                choices: [{
                  index: 0,
                  delta: {
                    role: 'assistant',
                    reasoning_content: 'Need to search weather first.',
                    tool_calls: [{
                      index: 0,
                      id: 'call_gs_1',
                      type: 'function',
                      function: { name: 'google_search', arguments: JSON.stringify({ queries: ['Tokyo weather today', 'Tokyo forecast'] }) },
                    }],
                  } as never,
                  finish_reason: null,
                }],
              });
              yield ok({
                id: 'chatcmpl_1',
                object: 'chat.completion.chunk' as const,
                created: 1,
                model: 'deepseek-v4.1-flash',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
                usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
              });
              return;
            }
            yield ok({
              id: 'chatcmpl_2',
              object: 'chat.completion.chunk' as const,
              created: 2,
              model: 'deepseek-v4.1-flash',
              choices: [{
                index: 0,
                delta: { role: 'assistant', reasoning_content: 'Summarizing.', content: 'Tokyo is 22C and sunny with a light breeze.' } as never,
                finish_reason: null,
              }],
            });
            yield ok({
              id: 'chatcmpl_2',
              object: 'chat.completion.chunk' as const,
              created: 2,
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 250, completion_tokens: 30, total_tokens: 280 },
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'What is the weather in Tokyo?' }] }],
          systemInstruction: { parts: [{ text: 'You are a search engine bot.' }] },
          tools: [{
            googleSearch: {
              excludeDomains: ['spam.example.com'],
              timeRangeFilter: {
                startTime: '2026-01-01T00:00:00Z',
                endTime: '2026-12-31T23:59:59Z',
              },
              enhancedContent: { imageSearch: { maxResultCount: 5 } },
            },
          }],
          toolConfig: {
            retrievalConfig: {
              languageCode: 'ja-JP',
              latLng: { latitude: 35.6762, longitude: 139.6503 },
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      expect(observedPayloads).toHaveLength(2);
      expect(searchCalls.map(c => c.query)).toEqual(['Tokyo weather today', 'Tokyo forecast']);
      expect(searchCalls[0]?.blockedDomains).toEqual(['spam.example.com']);
      expect(searchCalls[0]?.publishedAfter).toBe('2026-01-01T00:00:00Z');
      expect(searchCalls[0]?.publishedBefore).toBe('2026-12-31T23:59:59Z');
      expect(searchCalls[0]?.language).toBe('ja-JP');
      expect(searchCalls[0]?.userLocation).toEqual({
        coordinates: { latitude: 35.6762, longitude: 139.6503 },
      });

      const body = JSON.parse(res.bodyText) as GeminiGenerateContentResult;
      const candidate = body.candidates?.[0];
      expect(candidate?.finishReason).toBe('STOP');
      expect(candidate?.content?.parts?.[0]?.text).toBe('Tokyo is 22C and sunny with a light breeze.');
      expect(candidate?.content?.parts?.some(part => part.thought === true)).toBe(false);
      expect(candidate?.groundingMetadata).toEqual({
        webSearchQueries: ['Tokyo weather today', 'Tokyo forecast'],
        groundingChunks: [
          { web: { uri: 'https://example.com/a', title: 'Example A', domain: 'example.com' } },
          { web: { uri: 'https://example.com/b', title: 'Example B', domain: 'example.com' } },
        ],
      });
      expect(body.usageMetadata).toMatchObject({
        promptTokenCount: 350,
        candidatesTokenCount: 50,
        totalTokenCount: 400,
      });
    });
  });

  it('shims urlContext and combines googleSearch + urlContext in one request with urlContextMetadata and groundingChunks', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
      makeTestUpstreamModel({ id: 'claude-count', endpoints: { anthropicMessages: {} } }),
      makeTestUpstreamModel({
        id: 'gemini-url-native',
        endpoints: { geminiGenerateContent: {} },
        options: stubUpstreamOptions({ geminiGenerateContentUrlContext: 'native' }),
      }),
    ]);

    const fetchedRequests: WebSearchFetchPageRequest[] = [];
    const services: GatewayServices = {
      ...env.services,
      localWebSearch: makeLocalWebSearchStub({
        search: async () => ({
          type: 'ok',
          results: [{ source: 'https://docs.example.com/guide', title: 'Guide', content: [{ type: 'text', text: 'Overview' }] }],
        }),
        fetchPage: async req => {
          fetchedRequests.push(req);
          return {
            type: 'ok',
            pages: [{ url: 'https://docs.example.com/guide', title: 'Guide', content: 'Full page details.', truncated: false, fullContentBytes: 18 }],
            failures: [{ url: 'https://bad.example.com/404', errorCode: 'unavailable', message: '404' }],
          };
        },
      }),
    };

    let turn = 0;
    const observedChatMessages: unknown[] = [];
    const observedCountToolNames: string[][] = [];
    const observedNativeTools: unknown[] = [];
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (req, scope) => {
          turn += 1;
          const currentTurn = turn;
          observedChatMessages.push(req.payload.messages);
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            if (currentTurn === 1) {
              yield ok({
                id: 'c_1',
                object: 'chat.completion.chunk' as const,
                created: 1,
                model: 'deepseek-v4.1-flash',
                choices: [{
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_s',
                        type: 'function',
                        function: { name: 'google_search', arguments: JSON.stringify({ queries: ['example guide'] }) },
                      },
                      {
                        index: 1,
                        id: 'call_u',
                        type: 'function',
                        function: { name: 'url_context', arguments: JSON.stringify({ urls: ['https://docs.example.com/guide', 'https://bad.example.com/404'] }) },
                      },
                    ],
                  },
                  finish_reason: null,
                }],
              });
              yield ok({
                id: 'c_1',
                object: 'chat.completion.chunk' as const,
                created: 1,
                model: 'deepseek-v4.1-flash',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              });
              return;
            }
            yield ok({
              id: 'c_2',
              object: 'chat.completion.chunk' as const,
              created: 2,
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Guide says: Full page details.' }, finish_reason: 'stop' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
        anthropicMessagesCountTokens: async req => {
          observedCountToolNames.push((req.payload.tools ?? []).map(t => ('name' in t ? t.name : '')));
          return { response: operationOk({ status: 200, headers: [] }, { total_tokens: 55 }) };
        },
        geminiGenerateContent: async (req, scope) => {
          observedNativeTools.push(req.payload.tools);
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'native urlContext ok' }] }, finishReason: 'STOP' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Summarize https://docs.example.com/guide' }] }],
          tools: [{ googleSearch: {} }, { urlContext: {} }],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });

      expect(res.status).toBe(200);
      expect(fetchedRequests.map(r => r.urls)).toEqual([['https://docs.example.com/guide', 'https://bad.example.com/404']]);
      expect(fetchedRequests[0]?.maxBytes).toBe(65_536);
      const body = JSON.parse(res.bodyText) as GeminiGenerateContentResult;
      const candidate = body.candidates?.[0];
      const parts = candidate?.content?.parts ?? [];
      expect(parts.slice(0, 4).map(p => (p.toolCall ? `call:${p.toolCall.toolType}` : `resp:${p.toolResponse?.toolType}`))).toEqual([
        'call:GOOGLE_SEARCH_WEB',
        'call:URL_CONTEXT',
        'resp:GOOGLE_SEARCH_WEB',
        'resp:URL_CONTEXT',
      ]);
      expect(parts[3]?.toolResponse?.response).toEqual({
        urlMetadata: [
          { retrievedUrl: 'https://docs.example.com/guide', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
          { retrievedUrl: 'https://bad.example.com/404', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_ERROR' },
        ],
      });
      expect(parts[4]?.text).toBe('Guide says: Full page details.');
      expect(candidate?.groundingMetadata?.groundingChunks).toEqual([
        { web: { uri: 'https://docs.example.com/guide', title: 'Guide', domain: 'docs.example.com' } },
      ]);
      expect(candidate?.urlContextMetadata).toEqual({
        urlMetadata: [
          { retrievedUrl: 'https://docs.example.com/guide', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
          { retrievedUrl: 'https://bad.example.com/404', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_ERROR' },
        ],
      });

      // Turn 2 replay restores full URL page text from the signed thoughtSignature sidecar.
      const replayRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [
            { role: 'user', parts: [{ text: 'Summarize https://docs.example.com/guide' }] },
            candidate!.content,
            { role: 'user', parts: [{ text: 'Quote the details' }] },
          ],
          tools: [{ googleSearch: {} }, { urlContext: {} }],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });
      expect(replayRes.status).toBe(200);
      const replayedMsgs = observedChatMessages[2] as Array<{ role: string; content?: string }>;
      expect(replayedMsgs.some(m => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('Full page details.'))).toBe(true);

      // Native Gemini target passes urlContext verbatim when option is 'native'.
      const nativeRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/gemini-url-native:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Read https://example.com' }] }],
          tools: [{ urlContext: {} }],
        }),
      });
      expect(nativeRes.status).toBe(200);
      expect(observedNativeTools[0]).toEqual([{ urlContext: {} }]);

      // Translated :countTokens rewrites both googleSearch and urlContext.
      const countRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/claude-count:countTokens',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Count me' }] }],
          tools: [{ googleSearch: {} }, { urlContext: {} }],
        }),
      });
      expect(countRes.status).toBe(200);
      expect(observedCountToolNames[0]).toEqual(['google_search', 'url_context']);
    });
  });

  it('allocates collision-free helper names, honors includeServerSideToolInvocations replay, and keeps client calls intact', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const services: GatewayServices = {
      ...env.services,
      localWebSearch: makeLocalWebSearchStub({
        search: async () => ({
          type: 'ok',
          results: [{ source: 'https://example.com/news', title: 'News', content: [{ type: 'text', text: 'Breaking news' }] }],
        }),
      }),
    };

    const seenToolNames: string[][] = [];
    const seenMessages: unknown[] = [];
    let callCount = 0;

    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (req, scope) => {
          callCount += 1;
          const idx = callCount;
          seenToolNames.push((req.payload.tools ?? []).map(tool => (tool.type === 'function' ? tool.function.name : '')));
          seenMessages.push(req.payload.messages);
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            if (idx === 1) {
              // Mixed server + client call: aliased `google_search_2` + client `google_search`.
              yield ok({
                id: 'mix_1',
                object: 'chat.completion.chunk' as const,
                created: 1,
                model: 'deepseek-v4.1-flash',
                choices: [{
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      { index: 0, id: 'call_srv', type: 'function', function: { name: 'google_search_2', arguments: '{"queries":["latest"]}' } },
                      { index: 1, id: 'call_cli', type: 'function', function: { name: 'google_search', arguments: '{"local":"arg"}' } },
                    ],
                  },
                  finish_reason: 'tool_calls',
                }],
              });
              return;
            }
            yield ok({
              id: 'mix_2',
              object: 'chat.completion.chunk' as const,
              created: 2,
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Final answer after replay.' }, finish_reason: 'stop' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const turn1 = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Search and run local tool' }] }],
          tools: [
            { functionDeclarations: [{ name: 'google_search', description: 'Client local tool' }] },
            { googleSearch: {} },
          ],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });

      expect(turn1.status).toBe(200);
      expect(seenToolNames[0]).toEqual(['google_search', 'google_search_2']);
      const body1 = JSON.parse(turn1.bodyText) as GeminiGenerateContentResult;
      const parts1 = body1.candidates?.[0]?.content?.parts ?? [];
      expect(parts1.some(p => p.toolCall?.toolType === 'GOOGLE_SEARCH_WEB')).toBe(true);
      const wireServerResponse = parts1.find(p => p.toolResponse?.toolType === 'GOOGLE_SEARCH_WEB');
      expect(wireServerResponse?.toolResponse?.response).toEqual({ queries: ['latest'] });
      expect(parts1.some(p => p.functionCall?.name === 'google_search')).toBe(true);
      expect(body1.candidates?.[0]?.groundingMetadata?.groundingChunks).toHaveLength(1);

      // Turn 2 echoes Turn 1's model content (including toolCall/toolResponse) + client functionResponse.
      const turn2 = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [
            { role: 'user', parts: [{ text: 'Search and run local tool' }] },
            body1.candidates![0]!.content,
            { role: 'user', parts: [{ functionResponse: { id: 'call_cli', name: 'google_search', response: { ok: true } } }] },
          ],
          tools: [
            { functionDeclarations: [{ name: 'google_search', description: 'Client local tool' }] },
            { googleSearch: {} },
          ],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });
      expect(turn2.status).toBe(200);
      expect(JSON.parse(turn2.bodyText).candidates[0].content.parts[0].text).toBe('Final answer after replay.');
      // Sidecar restores the full aliased functionCall (`google_search_2`) and search results.
      const replayedMessages = seenMessages[1] as Array<{ role: string; tool_calls?: Array<{ function: { name: string } }>; content?: string }>;
      expect(replayedMessages.some(m => m.role === 'assistant' && m.tool_calls?.some(tc => tc.function.name === 'google_search_2'))).toBe(true);
      expect(replayedMessages.some(m => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('Breaking news'))).toBe(true);
    });
  });

  it('passes googleSearch verbatim on native Gemini targets when option is native and shims when option is shim', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'gemini-native',
        endpoints: { geminiGenerateContent: {} },
        options: stubUpstreamOptions({ geminiGenerateContentWebSearch: 'native' }),
      }),
      makeTestUpstreamModel({
        id: 'gemini-shimmed',
        endpoints: { geminiGenerateContent: {} },
        options: stubUpstreamOptions({ geminiGenerateContentWebSearch: 'shim' }),
      }),
    ]);

    const services: GatewayServices = {
      ...env.services,
      localWebSearch: makeLocalWebSearchStub({
        search: async () => ({
          type: 'ok',
          results: [{ source: 'https://example.com/native-shim', title: 'Shimmed', content: [{ type: 'text', text: 'data' }] }],
        }),
      }),
    };

    const observedPayloads: GeminiGenerateContentPayload<TextValue>[] = [];
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (req, scope) => {
          observedPayloads.push(req.payload);
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            if (req.model.id === 'gemini-shimmed' && observedPayloads.length === 2) {
              yield ok({
                candidates: [{
                  index: 0,
                  content: {
                    role: 'model',
                    parts: [{
                      functionCall: { id: 'fc_1', name: 'google_search', args: { queries: ['q'] } },
                      thoughtSignature: 'UPSTREAM_GEMINI_SIG_1',
                    }],
                  },
                  finishReason: 'STOP',
                }],
              });
              return;
            }
            yield ok({
              candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const nativeRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/gemini-native:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          tools: [{ googleSearch: {} }],
        }),
      });
      expect(nativeRes.status).toBe(200);
      expect(observedPayloads[0]?.tools).toEqual([{ googleSearch: {} }]);

      const shimmedRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/gemini-shimmed:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          tools: [{ googleSearch: {} }],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });
      expect(shimmedRes.status).toBe(200);
      expect(observedPayloads[1]?.tools?.[0]?.functionDeclarations?.[0]?.name).toBe('google_search');
      const shimmedBody = JSON.parse(shimmedRes.bodyText) as GeminiGenerateContentResult;
      expect(shimmedBody.candidates?.[0]?.groundingMetadata?.groundingChunks).toEqual([
        { web: { uri: 'https://example.com/native-shim', title: 'Shimmed', domain: 'example.com' } },
      ]);

      // Turn 2 replay on native Gemini + shim restores the upstream thoughtSignature on the expanded functionCall part.
      const replayNativeRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/gemini-shimmed:generateContent',
        body: jsonBody({
          contents: [
            { role: 'user', parts: [{ text: 'hi' }] },
            shimmedBody.candidates![0]!.content,
            { role: 'user', parts: [{ text: 'follow up' }] },
          ],
          tools: [{ googleSearch: {} }],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });
      expect(replayNativeRes.status).toBe(200);
      const replayedTurn = observedPayloads[3]?.contents?.[1];
      expect(replayedTurn?.parts?.[0]).toEqual({
        functionCall: { id: 'fc_1', name: 'google_search', args: { queries: ['q'] } },
        thoughtSignature: 'UPSTREAM_GEMINI_SIG_1',
      });
    });
  });

  it('rejects malformed googleSearch tool config with 400 and lets unshimmed sibling tools fail at translation', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const badRange = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
      url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
      body: jsonBody({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        tools: [{ googleSearch: { timeRangeFilter: { startTime: 'not-a-date' } } }],
      }),
    });
    expect(badRange.status).toBe(400);
    expect(JSON.parse(badRange.bodyText)).toMatchObject({ error: { code: 400, status: 'INVALID_ARGUMENT' } });

    const mixedUnsupported = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
      url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
      body: jsonBody({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        tools: [{ googleSearch: {}, codeExecution: {} }],
      }),
    });
    expect(mixedUnsupported.status).toBe(400);
    expect(JSON.parse(mixedUnsupported.bodyText)).toMatchObject({
      error: { code: 400, status: 'INVALID_ARGUMENT', message: expect.stringContaining('codeExecution') },
    });
  });

  it('supports googleSearch imageSearch searchTypes and populates imageSearchQueries and image groundingChunks', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const searchCalls: WebSearchBackendRequest[] = [];
    const services: GatewayServices = {
      ...env.services,
      localWebSearch: makeLocalWebSearchStub({
        search: async req => {
          searchCalls.push(req);
          return {
            type: 'ok',
            results: [],
            images: [{
              imageUrl: 'https://cdn.example.com/eiffel.jpg',
              sourceUrl: 'https://paris.example.com/eiffel',
              title: 'Eiffel Tower',
              domain: 'paris.example.com',
              description: 'Eiffel Tower at dusk',
            }],
          };
        },
      }),
    };

    let turn = 0;
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          turn += 1;
          const idx = turn;
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            if (idx === 1) {
              yield ok({
                id: 'img_1',
                object: 'chat.completion.chunk' as const,
                created: 1,
                model: 'deepseek-v4.1-flash',
                choices: [{
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [{
                      index: 0,
                      id: 'call_img_1',
                      type: 'function',
                      function: { name: 'google_search', arguments: JSON.stringify({ image_queries: ['Eiffel Tower night'] }) },
                    }],
                  },
                  finish_reason: 'tool_calls',
                }],
              });
              return;
            }
            yield ok({
              id: 'img_2',
              object: 'chat.completion.chunk' as const,
              created: 2,
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Here is an Eiffel Tower photo.' }, finish_reason: 'stop' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Find a photo of the Eiffel Tower' }] }],
          tools: [{ googleSearch: { searchTypes: { imageSearch: {} } } }],
        }),
      });
      expect(res.status).toBe(200);
      expect(searchCalls).toHaveLength(1);
      expect(searchCalls[0]).toMatchObject({
        query: 'Eiffel Tower night',
        searchTypes: { web: false, images: true },
      });
      const body = JSON.parse(res.bodyText) as GeminiGenerateContentResult;
      expect(body.candidates?.[0]?.groundingMetadata).toEqual({
        imageSearchQueries: ['Eiffel Tower night'],
        groundingChunks: [{
          image: {
            imageUri: 'https://cdn.example.com/eiffel.jpg',
            sourceUri: 'https://paris.example.com/eiffel',
            domain: 'paris.example.com',
            title: 'Eiffel Tower',
          },
        }],
      });
    });
  });

  it('matches official Vertex semantics for mode=NONE, parallel SSTI order, tolerant googleSearch config, and :countTokens', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
      makeTestUpstreamModel({ id: 'claude-count', endpoints: { anthropicMessages: {} } }),
    ]);

    const searchCalls: WebSearchBackendRequest[] = [];
    const services: GatewayServices = {
      ...env.services,
      localWebSearch: makeLocalWebSearchStub({
        search: async req => {
          searchCalls.push(req);
          return {
            type: 'ok',
            results: [{ source: `https://news.example.com/${searchCalls.length}`, title: `News ${searchCalls.length}`, content: [{ type: 'text', text: `item ${searchCalls.length}` }] }],
          };
        },
      }),
    };

    const observedChatPayloads: OpenAIChatCompletionsPayloadEx<TextValue>[] = [];
    const observedAnthropicToolChoices: unknown[] = [];
    const observedCountToolNames: string[][] = [];
    let chatTurn = 0;

    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (req, scope) => {
          chatTurn += 1;
          const idx = chatTurn;
          observedChatPayloads.push(req.payload);
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            if (idx === 1) {
              // Emit two parallel google_search calls in one turn.
              yield ok({
                id: 'par_1',
                object: 'chat.completion.chunk' as const,
                created: 1,
                model: 'deepseek-v4.1-flash',
                choices: [{
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      { index: 0, id: 'call_s1', type: 'function', function: { name: 'google_search', arguments: '{"queries":["ts"]}' } },
                      { index: 1, id: 'call_s2', type: 'function', function: { name: 'google_search', arguments: '{"queries":["rust"]}' } },
                    ],
                  },
                  finish_reason: 'tool_calls',
                }],
              });
              return;
            }
            yield ok({
              id: `par_${idx}`,
              object: 'chat.completion.chunk' as const,
              created: idx,
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Combined answer.' }, finish_reason: 'stop' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
        anthropicMessages: async (req, scope) => {
          observedAnthropicToolChoices.push(req.payload.tool_choice);
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              type: 'message_start',
              message: {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                model: 'claude-count',
                content: [],
                stop_reason: null,
                stop_details: null,
                container: null,
                diagnostics: null,
                stop_sequence: null,
                usage: {
                  input_tokens: 10,
                  output_tokens: 0,
                  cache_creation: null,
                  cache_creation_input_tokens: null,
                  cache_read_input_tokens: null,
                  inference_geo: null,
                  output_tokens_details: null,
                  server_tool_use: null,
                  service_tier: null,
                },
              },
            });
            yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } });
            yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Grounded.' } });
            yield ok({ type: 'content_block_stop', index: 0 });
            yield ok({
              type: 'message_delta',
              delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null },
              usage: { input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens_details: null, server_tool_use: null, output_tokens: 2 },
            });
            yield ok({ type: 'message_stop' });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
        anthropicMessagesCountTokens: async req => {
          observedCountToolNames.push((req.payload.tools ?? []).map(t => ('name' in t ? t.name : '')));
          return { response: operationOk({ status: 200, headers: [] }, { total_tokens: 42 }) };
        },
      },
    }, async () => {
      // 1. mode=NONE with client functionDeclarations + googleSearch:
      //    all client declarations stay in `tools` (preserving prompt-prefix cache) while
      //    `tool_choice` restricts calls to `google_search`, tolerant excludeDomains /
      //    inverted timeRangeFilter / empty searchTypes succeed, and parallel SSTI emits
      //    all toolCalls before all toolResponses.
      const res1 = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Search ts and rust' }] }],
          tools: [
            { functionDeclarations: [{ name: 'disabled_client_fn', description: 'Should be suppressed by mode=NONE' }] },
            {
              googleSearch: {
                excludeDomains: ['', 'https://spam.example.com/path'],
                timeRangeFilter: { startTime: '2026-12-31T00:00:00Z', endTime: '2026-01-01T00:00:00Z' },
                searchTypes: {},
              },
            },
          ],
          toolConfig: {
            includeServerSideToolInvocations: true,
            functionCallingConfig: { mode: 'NONE' },
          },
        }),
      });
      expect(res1.status).toBe(200);
      const expectedAllowedSearchChoice = {
        type: 'allowed_tools',
        allowed_tools: {
          mode: 'auto',
          tools: [{ type: 'function', function: { name: 'google_search' } }],
        },
      };
      expect(observedChatPayloads[0]?.tool_choice).toEqual(expectedAllowedSearchChoice);
      expect(observedChatPayloads[1]?.tool_choice).toEqual(expectedAllowedSearchChoice);
      expect((observedChatPayloads[0]?.tools ?? []).map(t => (t.type === 'function' ? t.function.name : ''))).toEqual([
        'disabled_client_fn',
        'google_search',
      ]);
      expect((observedChatPayloads[1]?.tools ?? []).map(t => (t.type === 'function' ? t.function.name : ''))).toEqual([
        'disabled_client_fn',
        'google_search',
      ]);
      expect(searchCalls[0]?.blockedDomains).toEqual(['spam.example.com']);
      expect(searchCalls[0]?.publishedAfter).toBeUndefined();
      expect(searchCalls[0]?.publishedBefore).toBeUndefined();

      // 1b. mode=NONE without client functionDeclarations clears functionCallingConfig
      //     (works on Anthropic Messages too); combining with client declarations rejects
      //     with 400 on Anthropic Messages at translation rather than stripping tools.
      const anthropicSearchOnlyNone = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/claude-count:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Search only' }] }],
          tools: [{ googleSearch: {} }],
          toolConfig: { functionCallingConfig: { mode: 'NONE' } },
        }),
      });
      expect(anthropicSearchOnlyNone.status).toBe(200);
      expect(observedAnthropicToolChoices).toEqual([undefined]);

      const anthropicMixedNone = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/claude-count:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Search with disabled fn' }] }],
          tools: [
            { functionDeclarations: [{ name: 'disabled_client_fn', description: 'Client fn' }] },
            { googleSearch: {} },
          ],
          toolConfig: { functionCallingConfig: { mode: 'NONE' } },
        }),
      });
      expect(anthropicMixedNone.status).toBe(400);
      expect(JSON.parse(anthropicMixedNone.bodyText)).toMatchObject({ error: { code: 400, status: 'INVALID_ARGUMENT' } });

      const body1 = JSON.parse(res1.bodyText) as GeminiGenerateContentResult;
      const parts1 = body1.candidates?.[0]?.content?.parts ?? [];
      expect(parts1.slice(0, 4).map(p => (p.toolCall ? `call:${p.toolCall.id}` : `resp:${p.toolResponse?.id}`))).toEqual([
        'call:call_s1',
        'call:call_s2',
        'resp:call_s1',
        'resp:call_s2',
      ]);
      expect(body1.candidates?.[0]?.groundingMetadata?.groundingChunks).toEqual([
        { web: { uri: 'https://news.example.com/1', title: 'News 1', domain: 'news.example.com' } },
        { web: { uri: 'https://news.example.com/2', title: 'News 2', domain: 'news.example.com' } },
      ]);

      // 2. Turn 2 replay when client echoes Vertex-style toolResponse omitting `response` (relying on signed thoughtSignature).
      const vertexStyleModelContent = {
        role: 'model',
        parts: parts1.map(p => (p.toolResponse
          ? { toolResponse: { id: p.toolResponse.id, toolType: p.toolResponse.toolType }, thoughtSignature: p.thoughtSignature }
          : p)),
      };
      const res2 = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [
            { role: 'user', parts: [{ text: 'Search ts and rust' }] },
            vertexStyleModelContent,
            { role: 'user', parts: [{ text: 'Follow up' }] },
          ],
          tools: [{ googleSearch: {} }],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });
      expect(res2.status).toBe(200);
      const vertexReplayedMessages = observedChatPayloads[2]?.messages ?? [];
      expect(vertexReplayedMessages.some(m => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('item 1'))).toBe(true);

      // 2b. Editing toolCall.args while keeping an old thoughtSignature rejects stale sidecar results.
      const tamperedModelContent = {
        role: 'model',
        parts: parts1.map(p => (p.toolCall
          ? { toolCall: { ...p.toolCall, args: { queries: ['edited query'] } } }
          : p.toolResponse
            ? { toolResponse: { id: p.toolResponse.id, toolType: p.toolResponse.toolType }, thoughtSignature: p.thoughtSignature }
            : p)),
      };
      const res2Tampered = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [
            { role: 'user', parts: [{ text: 'Search ts and rust' }] },
            tamperedModelContent,
            { role: 'user', parts: [{ text: 'Follow up' }] },
          ],
          tools: [{ googleSearch: {} }],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });
      expect(res2Tampered.status).toBe(200);
      const tamperedMessages = observedChatPayloads[3]?.messages ?? [];
      expect(tamperedMessages.some(m => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('item 1'))).toBe(false);
      expect(tamperedMessages.some(m => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('not preserved'))).toBe(true);

      // 3. :countTokens on translated Anthropic target rewrites shimmed tools and rejects unshimmed tools.
      const countOk = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/claude-count:countTokens',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Count me' }] }],
          tools: [{ googleSearch: {} }],
        }),
      });
      expect(countOk.status).toBe(200);
      expect(JSON.parse(countOk.bodyText)).toEqual({ totalTokens: 42 });
      expect(observedCountToolNames[0]).toEqual(['google_search']);

      const countBad = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/claude-count:countTokens',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Count me' }] }],
          tools: [{ codeExecution: {} }],
        }),
      });
      expect(countBad.status).toBe(400);
    });
  });

  it('cancels in-flight hosted search when the client aborts', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    let searchAborted = false;
    let notifySearchStarted!: () => void;
    const searchStarted = new Promise<void>(resolve => { notifySearchStarted = resolve; });

    const services: GatewayServices = {
      ...env.services,
      localWebSearch: makeLocalWebSearchStub({
        search: vi.fn(async req => {
          notifySearchStarted();
          await new Promise<void>(resolve => {
            if (req.signal?.aborted) {
              searchAborted = true;
              resolve();
              return;
            }
            req.signal?.addEventListener('abort', () => {
              searchAborted = true;
              resolve();
            }, { once: true });
          });
          return { type: 'ok' as const, results: [] };
        }),
      }),
    };

    const controller = new AbortController();
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: 'abort_1',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'deepseek-v4.1-flash',
              choices: [{
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'google_search', arguments: '{"queries":["slow"]}' } }],
                },
                finish_reason: 'tool_calls',
              }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const pending = runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:streamGenerateContent?alt=sse',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'slow search' }] }],
          tools: [{ googleSearch: {} }],
        }),
        signal: controller.signal,
      });

      await searchStarted;
      controller.abort('client_disconnected');
      await pending;
      expect(searchAborted).toBe(true);
    });
  });
});

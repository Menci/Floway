import { describe, expect, it, vi } from 'vitest';

import {
  serializeBufferedHttpResponseBody,
  type GatewayServices,
  type InboundHttpRequestBody,
} from '../../../../src/pipelines/common/index.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestUpstreamModel,
  rawHttpBodyFromInboundBody,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import type { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import {
  createLocalWebSearchStub,
  DEFAULT_WEB_SEARCH_CONFIG,
  type WebSearchBackendRequest,
  type WebSearchFetchPageRequest,
} from '@floway-dev/gateway-web-search/testing';
import {
  decodeCanonicalBase64,
  parseJSONWithRawNumbers,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  createHostScope,
  createStream,
  err,
  ok,
  type Result,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { serializeSseFrame } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentResult,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import { withMockedFetch } from '@floway-dev/test-utils';
import {
  operationOk,
  type OperationStreamError,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const textDecoder = new TextDecoder();
const jsonBody = (value: unknown): InboundHttpRequestBody => ({ kind: 'json', value });
const PNG_1X1_BYTES = decodeCanonicalBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
)!;

const makeUpstreamRecord = (): UpstreamRecord => ({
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

const runGeminiHttpEntry = async (
  services: GatewayServices,
  request: {
    readonly url: string;
    readonly body: InboundHttpRequestBody;
    readonly signal?: AbortSignal;
  },
) => {
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: request.signal ?? new AbortController().signal,
    waitUntil: p => { bg.push(p); },
  });
  const call = host.run(getCompiledDataPlane().httpRoutes.geminiGenerateContent.entry, {
    'inbound.http.url': request.url,
    'inbound.http.method': 'POST',
    'inbound.http.headers': [['content-type', 'application/json']],
    'inbound.http.raw': rawHttpBodyFromInboundBody(host, request.body),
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
  return { status: head.status, bodyText };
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
      localWebSearch: createLocalWebSearchStub(env.repo, {
        search: async req => {
          searchCalls.push(req);
          return {
            type: 'ok',
            results: [
              {
                url: 'https://example.com/a',
                title: 'Example A',
                pageAge: '2026-04-01',
                content: [{ type: 'text', text: 'Tokyo weather is 22C sunny.' }],
              },
              {
                url: 'https://example.com/b',
                title: 'Example B',
                content: [{ type: 'text', text: 'Light breeze expected.' }],
              },
            ],
          };
        },
      }),
    };

    const observedPayloads: OpenAIChatCompletionsPayloadEx<TextValue>[] = [];
    let turnCount = 0;
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (req, scope) => {
          observedPayloads.push(req.payload);
          turnCount += 1;
          const turn = turnCount;
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            if (turn === 1) {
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
      const res = await runGeminiHttpEntry(services, {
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
              latLng: parseJSONWithRawNumbers('{"latitude":35.0,"longitude":139.6503}'),
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      expect(searchCalls.map(c => c.query)).toEqual(['Tokyo weather today', 'Tokyo forecast']);
      expect(searchCalls[0]?.blockedDomains).toEqual(['spam.example.com']);
      expect(searchCalls[0]?.publishedAfter).toBe('2026-01-01T00:00:00Z');
      expect(searchCalls[0]?.publishedBefore).toBe('2026-12-31T23:59:59Z');
      expect(searchCalls[0]?.language).toBe('ja-JP');
      expect(searchCalls[0]?.userLocation).toEqual({
        coordinates: { latitude: 35, longitude: 139.6503 },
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
      const turn2Messages = observedPayloads[1]?.messages ?? [];
      const toolMsg = turn2Messages.find(m => m.role === 'tool');
      expect(typeof toolMsg?.content === 'string' && toolMsg.content.includes('SearchResults(query=\\"Tokyo weather today\\"')).toBe(true);
      expect(typeof toolMsg?.content === 'string' && toolMsg.content.includes('PerQueryResult(index=\\"1.1.1\\", publication_time=\\"2026-04-01\\"')).toBe(true);
    });
  });

  it('shims urlContext and combines googleSearch + urlContext in one request with urlContextMetadata and groundingChunks', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
      makeTestUpstreamModel({
        id: 'gemini-url-native',
        endpoints: { geminiGenerateContent: {} },
        options: stubUpstreamOptions({ geminiGenerateContentUrlContext: 'native' }),
      }),
    ]);

    const fetchedRequests: WebSearchFetchPageRequest[] = [];
    const services: GatewayServices = {
      ...env.services,
      localWebSearch: createLocalWebSearchStub(env.repo, {
        search: async () => ({
          type: 'ok',
          results: [{ url: 'https://docs.example.com/guide', title: 'Guide', content: [{ type: 'text', text: 'Overview' }] }],
        }),
        fetchPage: async req => {
          fetchedRequests.push(req);
          return {
            type: 'ok',
            pages: [{ url: 'https://docs.example.com/guide', title: 'Guide', content: 'Full page details.', truncated: false, fullContentBytes: 18 }],
            failures: [{ url: 'https://bad.example.com/404', error: { code: 'unavailable', message: '404' } }],
          };
        },
      }),
    };

    let turn = 0;
    const observedChatMessages: unknown[] = [];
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
                        function: {
                          name: 'google_browse',
                          arguments: JSON.stringify({
                            urls: ['https://docs.example.com/guide#s1', 'https://docs.example.com/guide#s2', 'https://bad.example.com/404'],
                          }),
                        },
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
      const res = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Summarize https://docs.example.com/guide' }] }],
          tools: [{ googleSearch: {} }, { urlContext: {} }],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });

      expect(res.status).toBe(200);
      expect(fetchedRequests.map(r => r.urls)).toEqual([[
        'https://docs.example.com/guide#s1',
        'https://docs.example.com/guide#s2',
        'https://bad.example.com/404',
      ]]);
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
      const expectedUrlMetadata = [
        { retrievedUrl: 'https://docs.example.com/guide#s1', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
        { retrievedUrl: 'https://docs.example.com/guide#s2', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
        { retrievedUrl: 'https://bad.example.com/404', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_ERROR' },
      ];
      expect(parts[3]?.toolResponse?.response).toEqual({ urlMetadata: expectedUrlMetadata });
      expect(parts[4]?.text).toBe('Guide says: Full page details.');
      expect(candidate?.groundingMetadata?.groundingChunks).toEqual([
        { web: { uri: 'https://docs.example.com/guide', title: 'Guide', domain: 'docs.example.com' } },
      ]);
      expect(candidate?.urlContextMetadata).toEqual({ urlMetadata: expectedUrlMetadata });

      const replayRes = await runGeminiHttpEntry(services, {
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
      expect(replayedMsgs.some(m => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('SearchResults(results=[PerQueryResult(index=\\"1.1\\"') && m.content.includes('Full page details.'))).toBe(true);

      const nativeRes = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/gemini-url-native:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Read https://example.com' }] }],
          tools: [{ urlContext: {} }],
        }),
      });
      expect(nativeRes.status).toBe(200);
      expect(observedNativeTools[0]).toEqual([{ urlContext: {} }]);
    });
  });

  it('reuses cached urlContext pages across turns in one hosted-tool loop without discarding cached hits on a later batch error', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const fetchedRequests: WebSearchFetchPageRequest[] = [];
    const services: GatewayServices = {
      ...env.services,
      localWebSearch: createLocalWebSearchStub(env.repo, {
        fetchPage: async req => {
          fetchedRequests.push(req);
          if (fetchedRequests.length === 1) {
            return {
              type: 'ok',
              pages: [{ url: 'https://docs.example.com/guide', title: 'Guide', content: 'Cached body.', truncated: false, fullContentBytes: 12 }],
              failures: [],
            };
          }
          return { type: 'error', error: { code: 'too_many_requests', message: 'rate limited' } };
        },
      }),
    };

    let turn = 0;
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          turn += 1;
          const currentTurn = turn;
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            if (currentTurn <= 2) {
              const urls = currentTurn === 1
                ? ['https://docs.example.com/guide']
                : ['https://docs.example.com/other', 'https://docs.example.com/guide'];
              yield ok({
                id: `c_${currentTurn}`,
                object: 'chat.completion.chunk' as const,
                created: currentTurn,
                model: 'deepseek-v4.1-flash',
                choices: [{
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [{
                      index: 0,
                      id: `call_u_${currentTurn}`,
                      type: 'function',
                      function: { name: 'google_browse', arguments: JSON.stringify({ urls }) },
                    }],
                  },
                  finish_reason: null,
                }],
              });
              yield ok({
                id: `c_${currentTurn}`,
                object: 'chat.completion.chunk' as const,
                created: currentTurn,
                model: 'deepseek-v4.1-flash',
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              });
              return;
            }
            yield ok({
              id: 'c_3',
              object: 'chat.completion.chunk' as const,
              created: 3,
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Read two pages' }] }],
          tools: [{ urlContext: {} }],
        }),
      });
      expect(res.status, res.bodyText).toBe(200);
      expect(fetchedRequests.map(r => r.urls)).toEqual([
        ['https://docs.example.com/guide'],
        ['https://docs.example.com/other'],
      ]);
      const body = JSON.parse(res.bodyText) as GeminiGenerateContentResult;
      expect(body.candidates?.[0]?.urlContextMetadata).toEqual({
        urlMetadata: [
          { retrievedUrl: 'https://docs.example.com/guide', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
          { retrievedUrl: 'https://docs.example.com/other', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_ERROR' },
          { retrievedUrl: 'https://docs.example.com/guide', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
        ],
      });
    });
  });

  it('allocates collision-free helper names, honors includeServerSideToolInvocations replay, and keeps client calls intact', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const services: GatewayServices = {
      ...env.services,
      localWebSearch: createLocalWebSearchStub(env.repo, {
        search: async () => ({
          type: 'ok',
          results: [{ url: 'https://example.com/news', title: 'News', content: [{ type: 'text', text: 'Breaking news' }] }],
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
      const turn1 = await runGeminiHttpEntry(services, {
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

      const turn2 = await runGeminiHttpEntry(services, {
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
      localWebSearch: createLocalWebSearchStub(env.repo, {
        search: async () => ({
          type: 'ok',
          results: [{ url: 'https://example.com/native-shim', title: 'Shimmed', content: [{ type: 'text', text: 'data' }] }],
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
                }],
              });
              yield ok({
                candidates: [{
                  index: 0,
                  content: { role: 'model', parts: [{ text: '' }] },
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
      const nativeTools = [{ googleSearch: { searchTypes: { webSearch: {}, imageSearch: { future: true } } } }];
      const nativeRes = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/gemini-native:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          tools: nativeTools,
        }),
      });
      expect(nativeRes.status).toBe(200);
      expect(observedPayloads[0]?.tools).toEqual(nativeTools);

      const shimmedRes = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/gemini-shimmed:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          tools: [{ googleSearch: { searchTypes: { imageSearch: null } } }],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });
      expect(shimmedRes.status).toBe(200);
      expect(observedPayloads[1]?.tools?.flatMap(t => t.functionDeclarations?.map(f => f.name) ?? [])).toEqual(['google_search']);
      const shimmedBody = JSON.parse(shimmedRes.bodyText) as GeminiGenerateContentResult;
      expect(shimmedBody.candidates?.[0]?.content?.parts?.map(p =>
        p.toolCall ? `call:${p.toolCall.toolType}` : p.toolResponse ? `resp:${p.toolResponse.toolType}` : p.text)).toEqual([
        'call:GOOGLE_SEARCH_WEB',
        'resp:GOOGLE_SEARCH_WEB',
        'done',
      ]);
      expect(shimmedBody.candidates?.[0]?.groundingMetadata?.groundingChunks).toEqual([
        { web: { uri: 'https://example.com/native-shim', title: 'Shimmed', domain: 'example.com' } },
      ]);

      const replayNativeRes = await runGeminiHttpEntry(services, {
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

  it.each([
    { key: 'webSearch', value: false },
    { key: 'imageSearch', value: true },
    { key: 'imageSearch', value: [] },
  ])('rejects a non-object searchTypes.$key ($value) before model dispatch', async ({ key, value }) => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'chat', endpoints: { openaiChatCompletions: {} } }),
    ]);
    const unexpected = vi.fn(async (): Promise<never> => { throw new Error('Unexpected request'); });
    const res = await withUpstreamHandlers({
      custom: { openaiChatCompletions: unexpected },
    }, async () => await withMockedFetch(unexpected, async () => await runGeminiHttpEntry(env.services, {
      url: 'http://localhost/v1beta/models/chat:generateContent',
      body: jsonBody({
        contents: [{ role: 'user', parts: [{ text: 'Search' }] }],
        tools: [{ googleSearch: { searchTypes: { [key]: value } } }],
      }),
    })));
    expect(unexpected).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect(JSON.parse(res.bodyText)).toMatchObject({
      error: { status: 'INVALID_ARGUMENT', message: expect.stringContaining(`tools[0].googleSearch.searchTypes.${key}`) },
    });
    expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
  });

  it('rejects malformed googleSearch tool config with 400 and lets unshimmed sibling tools fail at translation', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const badRange = await runGeminiHttpEntry(env.services, {
      url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
      body: jsonBody({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        tools: [{ googleSearch: { timeRangeFilter: { startTime: 'not-a-date' } } }],
      }),
    });
    expect(badRange.status).toBe(400);
    expect(JSON.parse(badRange.bodyText)).toMatchObject({ error: { code: 400, status: 'INVALID_ARGUMENT' } });

    const mixedUnsupported = await runGeminiHttpEntry(env.services, {
      url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
      body: jsonBody({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        tools: [{ googleSearch: {}, codeExecution: {} }],
      }),
    });
    expect(mixedUnsupported.status).toBe(400);
    expect(JSON.parse(mixedUnsupported.bodyText)).toMatchObject({
      error: { code: 400, status: 'INVALID_ARGUMENT' },
    });
  });

  // https://docs.tavily.com/documentation/api-reference/endpoint/search
  // https://docs.tavily.com/documentation/api-reference/endpoint/extract
  it('replays WebP thumbnails without refetching and dispatches image, web and URL calls through Tavily', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
    const requests: Request[] = [];
    const page = 'https://paris.example.com/eiffel';
    const fetchedImageUrls: string[] = [];
    const services: GatewayServices = {
      ...env.services,
      externalResourceFetcher: async url => {
        fetchedImageUrls.push(url.href);
        if (url.pathname === '/redirect') {
          return new Response(null, { status: 302, headers: { location: 'https://cdn.blocked.test/image.jpg' } });
        }
        if (url.pathname === '/missing.jpg') return new Response(null, { status: 404 });
        return new Response(Uint8Array.from(PNG_1X1_BYTES), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
    };

    const observedPayloads: OpenAIChatCompletionsPayloadEx<TextValue>[] = [];
    let turn = 0;
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (req, scope) => {
          observedPayloads.push(req.payload);
          turn += 1;
          const idx = turn;
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            if (idx === 1 || idx === 4) {
              const calls = idx === 1 ? [{ name: 'google_image_search', args: { queries: ['Eiffel Tower night'] } }] : [
                { name: 'google_image_search', args: { queries: ['postcards'] } },
                { name: 'google_search', args: { queries: ['Paris guide'] } },
                { name: 'google_browse', args: { urls: [page] } },
              ];
              yield ok({
                id: 'img_1',
                object: 'chat.completion.chunk' as const,
                created: 1,
                model: 'deepseek-v4.1-flash',
                choices: [{
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: calls.map(({ name, args }, index) => ({
                      index, id: `call_${index}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
                    })),
                  },
                  finish_reason: 'tool_calls',
                }],
              });
              return;
            }
            yield ok({
              id: `img_${idx}`,
              object: 'chat.completion.chunk' as const,
              created: idx,
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { role: 'assistant', content: idx === 2 ? 'Here is an Eiffel Tower photo.' : 'Yes, I can still see image_0.webp.' }, finish_reason: 'stop' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => await withMockedFetch(async request => {
      requests.push(request);
      if (request.url === 'https://api.tavily.com/extract') return Response.json({ results: [{ url: page, raw_content: 'Full guide' }] });
      const { query } = await request.clone().json() as { query: string };
      if (query === 'postcards') {
        return Response.json({ results: [], images: ['https://cdn.example.com/redirect', 'https://cdn.example.com/missing.jpg'] });
      }
      return Response.json({
        results: [{
          url: page, title: 'Eiffel Tower', content: 'Paris overview',
          images: ['https://blocked.test/image.jpg', { url: 'https://cdn.example.com/eiffel.jpg', description: 'Eiffel Tower at dusk' }],
        }],
      });
    }, async () => {
      const res = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Find a photo of the Eiffel Tower' }] }],
          tools: [{ googleSearch: { searchTypes: { imageSearch: {}, webSearch: null }, excludeDomains: ['blocked.test'] } }],
          toolConfig: { includeServerSideToolInvocations: true },
        }),
      });
      expect(res.status).toBe(200);
      expect((observedPayloads[0]?.tools ?? []).map(t => (t.type === 'function' ? t.function.name : ''))).toEqual([
        'google_image_search',
      ]);
      const search = { max_results: 10, exclude_domains: ['blocked.test'] };
      const imageSearch = { ...search, include_images: true, include_image_descriptions: true };
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe('https://api.tavily.com/search');
      expect(await requests[0]!.json()).toEqual({ ...imageSearch, query: 'Eiffel Tower night' });
      expect(fetchedImageUrls).toEqual(['https://cdn.example.com/eiffel.jpg']);

      const turn1FollowupMessages = observedPayloads[1]?.messages ?? [];
      const imageToolMsg = turn1FollowupMessages.find(m => m.role === 'tool');
      expect(typeof imageToolMsg?.content === 'string' ? JSON.parse(imageToolMsg.content) : null).toEqual({
        retrieved_images: [{
          query: 'Eiffel Tower night',
          rank: 1,
          image_url: 'https://cdn.example.com/eiffel.jpg',
          filename: 'image_0.webp',
          landing_page_url: 'https://paris.example.com/eiffel',
          scene_description: 'Eiffel Tower at dusk',
          source_title: 'Eiffel Tower',
        }],
      });
      expect(turn1FollowupMessages.some(
        m => m.role === 'user' && Array.isArray(m.content) && m.content.some(
          part => part.type === 'image_url' && typeof part.image_url?.url === 'string' && part.image_url.url.startsWith('data:image/webp;base64,'),
        ),
      )).toBe(true);

      const body = JSON.parse(res.bodyText) as GeminiGenerateContentResult;
      const candidate = body.candidates?.[0];
      const parts = candidate?.content?.parts ?? [];
      expect(parts[0]?.toolCall).toMatchObject({ toolType: 'GOOGLE_SEARCH_IMAGE', args: { queries: ['Eiffel Tower night'] } });
      expect(parts[1]?.toolResponse).toMatchObject({ toolType: 'GOOGLE_SEARCH_IMAGE' });
      expect(typeof parts[1]?.thoughtSignature).toBe('string');
      expect(candidate?.groundingMetadata).toEqual({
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

      const turn2Res = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [
            { role: 'user', parts: [{ text: 'Find a photo of the Eiffel Tower' }] },
            candidate!.content,
            { role: 'user', parts: [{ text: 'Can you still see image_0.webp?' }] },
          ],
        }),
      });
      expect(turn2Res.status).toBe(200);
      expect(fetchedImageUrls).toHaveLength(1);
      expect(requests).toHaveLength(1);
      const turn2ReplayMessages = observedPayloads[2]?.messages ?? [];
      expect(turn2ReplayMessages.some(
        m => m.role === 'user' && Array.isArray(m.content) && m.content.some(
          part => part.type === 'image_url' && typeof part.image_url?.url === 'string' && part.image_url.url.startsWith('data:image/webp;base64,'),
        ),
      )).toBe(true);

      const bothRes = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Search web and images together' }] }],
          tools: [{ googleSearch: { searchTypes: { webSearch: {}, imageSearch: {} }, excludeDomains: ['blocked.test'] } }, { urlContext: {} }],
        }),
      });
      expect(bothRes.status).toBe(200);
      expect((observedPayloads[3]?.tools ?? []).map(t => (t.type === 'function' ? t.function.name : ''))).toEqual([
        'google_search',
        'google_image_search',
        'google_browse',
      ]);
      expect(requests).toHaveLength(4);
      for (const request of requests) {
        expect(request.method).toBe('POST');
        expect(request.headers.get('authorization')).toBe('Bearer test');
        expect(request.headers.get('content-type')).toBe('application/json');
      }
      const calls = await Promise.all(requests.slice(1).map(async request => ({ url: request.url, body: await request.json() })));
      expect(calls).toEqual(expect.arrayContaining([
        { url: 'https://api.tavily.com/search', body: { ...imageSearch, query: 'postcards' } },
        { url: 'https://api.tavily.com/search', body: { ...search, query: 'Paris guide' } },
        { url: 'https://api.tavily.com/extract', body: { urls: [page], extract_depth: 'basic', format: 'markdown' } },
      ]));
      // A failed thumbnail may fall back to its URL. A blocked redirect must never appear there.
      expect(fetchedImageUrls.slice(1)).toEqual(['https://cdn.example.com/redirect', 'https://cdn.example.com/missing.jpg']);
      const [fallback, web, browse] = observedPayloads[4]!.messages.filter(m => m.role === 'tool');
      expect(web?.content).toContain('Paris overview');
      expect(browse?.content).toContain('Full guide');
      expect(typeof fallback?.content === 'string' ? JSON.parse(fallback.content) : null).toEqual({
        retrieved_images: [{ query: 'postcards', rank: 2, image_url: 'https://cdn.example.com/missing.jpg' }],
      });
      const usage = await env.repo.webSearchUsage.listAll();
      expect(usage).toHaveLength(2);
      expect(usage).toEqual(expect.arrayContaining([
        expect.objectContaining({ backend: 'tavily', action: 'search', requests: 3 }),
        expect.objectContaining({ backend: 'tavily', action: 'fetch_page', requests: 1 }),
      ]));
    }));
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
      localWebSearch: createLocalWebSearchStub(env.repo, {
        search: async req => {
          searchCalls.push(req);
          return {
            type: 'ok',
            results: [{ url: `https://news.example.com/${searchCalls.length}`, title: `News ${searchCalls.length}`, content: [{ type: 'text', text: `item ${searchCalls.length}` }] }],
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
      // Client declarations stay in `tools` under mode=NONE to preserve the prompt-prefix cache across turns.
      const res1 = await runGeminiHttpEntry(services, {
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

      const anthropicSearchOnlyNone = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/claude-count:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Search only' }] }],
          tools: [{ googleSearch: {} }],
          toolConfig: { functionCallingConfig: { mode: 'NONE' } },
        }),
      });
      expect(anthropicSearchOnlyNone.status).toBe(200);
      expect(observedAnthropicToolChoices).toEqual([undefined]);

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

      const vertexStyleModelContent = {
        role: 'model',
        parts: parts1.map(p => (p.toolResponse
          ? { toolResponse: { id: p.toolResponse.id, toolType: p.toolResponse.toolType }, thoughtSignature: p.thoughtSignature }
          : p)),
      };
      const res2 = await runGeminiHttpEntry(services, {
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

      const tamperedModelContent = {
        role: 'model',
        parts: parts1.map(p => (p.toolCall
          ? { toolCall: { ...p.toolCall, args: { queries: ['edited query'] } } }
          : p.toolResponse
            ? { toolResponse: { id: p.toolResponse.id, toolType: p.toolResponse.toolType }, thoughtSignature: p.thoughtSignature }
            : p)),
      };
      const res2Tampered = await runGeminiHttpEntry(services, {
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
      const tamperedToolPayloads = tamperedMessages
        .filter((m): m is typeof m & { content: string } => m.role === 'tool' && typeof m.content === 'string')
        .map(m => JSON.parse(m.content) as Record<string, unknown>);
      expect(tamperedToolPayloads).toEqual([
        { notice: expect.any(String) },
        { notice: expect.any(String) },
      ]);

      const countOk = await runGeminiHttpEntry(services, {
        url: 'http://localhost/v1beta/models/claude-count:countTokens',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Count me' }] }],
          tools: [{ googleSearch: {} }],
        }),
      });
      expect(countOk.status).toBe(200);
      expect(JSON.parse(countOk.bodyText)).toEqual({ totalTokens: 42 });
      expect(observedCountToolNames[0]).toEqual(['google_search']);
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
      localWebSearch: createLocalWebSearchStub(env.repo, {
        search: async req => {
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
        },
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
      const pending = runGeminiHttpEntry(services, {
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

  it('propagates unexpected backend resolution failures and incomplete upstream streams', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'deepseek-v4.1-flash', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const brokenServices: GatewayServices = {
      ...env.services,
      localWebSearch: {
        ...createLocalWebSearchStub(env.repo, { search: async () => ({ type: 'ok', results: [] }) }),
        resolveBackend: async () => {
          throw new Error('corrupt search config in database');
        },
      },
    };

    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: 'err_1',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'deepseek-v4.1-flash',
              choices: [{
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{ index: 0, id: 'call_e', type: 'function', function: { name: 'google_search', arguments: '{"queries":["boom"]}' } }],
                },
                finish_reason: 'tool_calls',
              }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      await expect(runGeminiHttpEntry(brokenServices, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Search' }] }],
          tools: [{ googleSearch: {} }],
        }),
      })).rejects.toThrow('corrupt search config in database');
    });

    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield err({ kind: 'parse', message: 'malformed upstream chunk' });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runGeminiHttpEntry(env.services, {
        url: 'http://localhost/v1beta/models/deepseek-v4.1-flash:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'Search' }] }],
          tools: [{ googleSearch: {} }],
        }),
      });
      expect(res.status).toBe(502);
      expect(res.bodyText).toContain('malformed upstream chunk');
    });
  });
});

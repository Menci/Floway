import { describe, expect, test } from 'vitest';

import { createAnthropicMessagesEgress } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/egress.ts';
import { answerClaudeCodeProbe } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/stages/answer-claude-code-probe.ts';
import { disableAnthropicMessagesForcedToolReasoning } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/stages/disable-reasoning-on-forced-tool-choice.ts';
import {
  encodeWebSearchCitationPayload,
  encodeWebSearchResultPayload,
} from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/stages/hosted-tools/web-search.ts';
import { createAnthropicMessagesHostedToolsStage } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/stages/hosted-tools.ts';
import { normalizeAnthropicMessagesEmptyToolsToolChoice } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/stages/normalize-empty-tools-tool-choice.ts';
import { routeAnthropicMessages } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/stages/route.ts';
import { stripAnthropicMessagesBilling } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/stages/strip-billing-attribution.ts';
import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
  type LocalWebSearchRequest,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import type { GatewayServices } from '../../../../../src/data-plane/pipelines/common/services.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../../../../../src/tools/web-search/config.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, httpHead } from '../../common/helpers.ts';
import {
  anthropicTextEvents,
  assembleThreeChatPipelines,
  createMockLocalWebSearchEntry,
  createMockUpstreamPipeline,
  createMockUpstreamPlugin,
  createStubChatBody,
  jsonBytes,
  readBodyText,
  seedChatModel,
  streamFromItems,
  usageMetric,
} from '../common/helpers.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { asEntry, optional } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  createAnthropicMessagesUsage,
  toAnthropicMessagesUsageDelta,
  type AnthropicMessagesPayload,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { ProtocolStreamError } from '@floway-dev/upstream';

const sampleAnthropicEvents = (model: string, text: string): AnthropicMessagesStreamEventEx[] =>
  anthropicTextEvents(model, text, { id: 'msg_1', inputTokens: 18, outputTokens: 7 });

describe('anthropicMessages pipeline', () => {
  test('native streaming, non-streaming collection, in-band error performance failure, and body anthropic_beta rejection', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ payload, scope }) => {
        const fail = payload.messages.some(m => m.content === 'boom');
        const stream = streamFromItems<AnthropicMessagesStreamEventEx>(
          scope,
          fail
            ? [
                {
                  ok: true,
                  value: {
                    type: 'error',
                    error: { type: 'overloaded_error', message: 'Anthropic overloaded' },
                  },
                },
              ]
            : sampleAnthropicEvents(payload.model, 'Hello from Claude').map(value => ({ ok: true as const, value })),
        );
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
    });

    const { anthropicMessagesHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_claude',
      modelId: 'claude-test',
      endpoints: { anthropicMessages: {} },
    });

    // Reject body anthropic_beta with 400
    const hBad = createTestHost();
    const badCall = hBad.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'claude-test',
          max_tokens: 128,
          anthropic_beta: ['test-beta'],
          messages: [{ role: 'user', content: 'hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const badRes = await badCall;
    expect(badRes.http?.status).toBe(400);
    hBad.host.discard(badCall);
    hBad.host.close();
    await hBad.flushBackground();
    expect(hBad.errors).toEqual([]);

    // Streaming
    const hStream = createTestHost();
    const streamCall = hStream.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'claude-test',
          max_tokens: 128,
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const streamRes = await streamCall;
    expect(streamRes.http?.status).toBe(200);
    const sseText = await readBodyText(hStream.host, streamRes.http?.body ?? null);
    expect(sseText).toContain('event: message_start');
    expect(sseText).toContain('Hello from Claude');
    expect(sseText).toContain('event: message_stop');
    hStream.host.discard(streamCall);
    hStream.host.close();
    await hStream.flushBackground();
    expect(hStream.errors).toEqual([]);

    // Successful non-streaming collection
    const hNonStream = createTestHost();
    const nonStreamCall = hNonStream.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'claude-test',
          max_tokens: 128,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const nonStreamRes = await nonStreamCall;
    expect(nonStreamRes.http?.status).toBe(200);
    const nonStreamJson = JSON.parse(await readBodyText(hNonStream.host, nonStreamRes.http?.body ?? null)) as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(nonStreamJson.content.find(b => b.type === 'text')?.text).toBe('Hello from Claude');
    hNonStream.host.discard(nonStreamCall);
    hNonStream.host.close();
    await hNonStream.flushBackground();
    expect(hNonStream.errors).toEqual([]);

    // Non-streaming in-band error event -> 502 + performance error recorded, ZERO extra billed request
    const hErr = createTestHost();
    const errCall = hErr.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'claude-test',
          max_tokens: 128,
          stream: false,
          messages: [{ role: 'user', content: 'boom' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const errRes = await errCall;
    expect(errRes.http?.status).toBe(502);
    expect(await readBodyText(hErr.host, errRes.http?.body ?? null)).toContain('Anthropic overloaded');
    hErr.host.discard(errCall);
    hErr.host.close();
    await hErr.flushBackground();
    expect(hErr.errors).toEqual([]);

    const perfRows = await repo.performance.listAll();
    const totalErrors = perfRows.reduce((sum, row) => sum + row.errorsNoOutput + row.errorsWithOutput, 0);
    expect(totalErrors).toBe(1);
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.requests).toBe(2);
    expect(usageMetric(usageRows[0], 'input_tokens')).toBe(36);
    expect(usageMetric(usageRows[0], 'output_tokens')).toBe(14);
  });

  test('enforces message_stop on both streaming and non-streaming Anthropic Messages responses', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ payload, scope }) => {
        const events = sampleAnthropicEvents(payload.model, 'truncated').filter(e => e.type !== 'message_stop');
        return {
          http: httpHead(200),
          outcome: {
            kind: 'stream',
            stream: streamFromItems<AnthropicMessagesStreamEventEx>(
              scope,
              events.map(value => ({ ok: true as const, value })),
            ),
          },
        };
      }),
    });

    const { anthropicMessagesHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_trunc',
      modelId: 'claude-trunc',
      endpoints: { anthropicMessages: {} },
    });

    // 1. Non-streaming missing message_stop -> HTTP 502 with ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE
    const h1 = createTestHost();
    const c1 = h1.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'claude-trunc',
          max_tokens: 64,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const r1 = await c1;
    expect(r1.http?.status).toBe(502);
    expect(await readBodyText(h1.host, r1.http?.body ?? null)).toContain(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
    h1.host.discard(c1);
    h1.host.close();
    await h1.flushBackground();
    expect(h1.errors).toEqual([]);

    // 2. Streaming missing message_stop -> emits SSE event: error with ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE
    const h2 = createTestHost();
    const c2 = h2.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'claude-trunc',
          max_tokens: 64,
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const r2 = await c2;
    expect(r2.http?.status).toBe(200);
    const sse2 = await readBodyText(h2.host, r2.http?.body ?? null);
    expect(sse2).toContain('event: error');
    expect(sse2).toContain(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
    h2.host.discard(c2);
    h2.host.close();
    await h2.flushBackground();
    expect(h2.errors).toEqual([]);
  });

  test('answers Claude Code probe locally without calling upstream and strips billing attribution when flagged', async () => {
    let upstreamCalls = 0;
    const seenHeaders: HttpHeaders[] = [];
    const seenPayloads: AnthropicMessagesPayload[] = [];

    const plugin = createMockUpstreamPlugin('custom', {
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ headers, payload, scope }) => {
        upstreamCalls += 1;
        seenHeaders.push(headers);
        seenPayloads.push(payload);
        return {
          http: httpHead(200),
          outcome: {
            kind: 'stream',
            stream: streamFromItems<AnthropicMessagesStreamEventEx>(
              scope,
              sampleAnthropicEvents(payload.model, 'clean').map(value => ({ ok: true as const, value })),
            ),
          },
        };
      }),
    });

    const { anthropicMessagesHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_cc',
      modelId: 'claude-cc',
      endpoints: { anthropicMessages: {} },
      enabledFlags: ['strip-billing-attribution'],
    });

    // 1. Claude Code probe answered locally
    const h1 = createTestHost();
    const probeCall = h1.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [
          ['content-type', 'application/json'],
          ['user-agent', 'claude-cli/1.0.42 (external, cli)'],
        ],
        'http.body': jsonBytes({
          model: 'claude-cc',
          max_tokens: 1,
          stream: false,
          messages: [{ role: 'user', content: 'Hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const probeRes = await probeCall;
    expect(probeRes.http?.status).toBe(200);
    expect(upstreamCalls).toBe(0);
    const probeBody = JSON.parse(await readBodyText(h1.host, probeRes.http?.body ?? null)) as {
      stop_reason: string;
    };
    expect(probeBody.stop_reason).toBe('max_tokens');
    h1.host.discard(probeCall);
    h1.host.close();
    await h1.flushBackground();
    expect(h1.errors).toEqual([]);

    // 2. Real request strips billing text & claude-code-20250219 beta header
    const h2 = createTestHost();
    const realCall = h2.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [
          ['content-type', 'application/json'],
          ['anthropic-beta', 'claude-code-20250219,prompt-caching-2024-07-31'],
        ],
        'http.body': jsonBytes({
          model: 'claude-cc',
          max_tokens: 64,
          stream: false,
          system: [
            { type: 'text', text: 'x-anthropic-billing-header: cc_version=1.0; cch=abcde;' },
            { type: 'text', text: 'Stay concise.' },
          ],
          messages: [{ role: 'user', content: 'Explain streams' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const realRes = await realCall;
    expect(realRes.http?.status).toBe(200);
    expect(upstreamCalls).toBe(1);
    expect(seenPayloads[0]?.system).toEqual([{ type: 'text', text: 'Stay concise.' }]);
    const betaHeader = seenHeaders[0]?.find(([k]) => k.toLowerCase() === 'anthropic-beta')?.[1];
    expect(betaHeader).toBe('prompt-caching-2024-07-31');
    h2.host.discard(realCall);
    h2.host.close();
    await h2.flushBackground();
    expect(h2.errors).toEqual([]);
  });

  test('hosted-tools web search shim runs sub-request with isolated services, emits pause_turn + web_search_tool_result, and handles replay citations', async () => {
    const subRequestCalls: Array<{ request: LocalWebSearchRequest; hadDump: boolean }> = [];
    const seenPayloads: AnthropicMessagesPayload[] = [];

    const localWebSearch = createMockLocalWebSearchEntry(async (request, subServices: Readonly<GatewayServices>) => {
      subRequestCalls.push({ request, hadDump: subServices.dump !== undefined });
      return {
        kind: 'provider',
        result: {
          type: 'ok',
          results: [
            {
              source: 'https://floway.example/docs',
              title: 'Floway Docs',
              content: [{ type: 'text', text: 'Floway pipeline v8 reference.' }],
              pageAge: '1 day ago',
            },
          ],
        },
      };
    });

    const plugin = createMockUpstreamPlugin('custom', {
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ payload, scope }) => {
        seenPayloads.push(payload);
        const isReplay = payload.messages.some(
          m => m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result'),
        );
        const events: AnthropicMessagesStreamEventEx[] = isReplay
          ? [
              {
                type: 'message_start',
                message: {
                  id: 'msg_ws_2',
                  type: 'message',
                  role: 'assistant',
                  model: payload.model,
                  content: [],
                  stop_reason: null,
                  stop_details: null,
                  container: null,
                  diagnostics: null,
                  stop_sequence: null,
                  usage: createAnthropicMessagesUsage(30, 0),
                },
              },
              { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } },
              {
                type: 'content_block_delta',
                index: 0,
                delta: {
                  type: 'citations_delta',
                  citation: {
                    type: 'search_result_location',
                    source: 'https://floway.example/docs',
                    title: 'Floway Docs',
                    cited_text: 'Floway pipeline v8 reference.',
                    search_result_index: 0,
                    start_block_index: 0,
                    end_block_index: 0,
                  },
                },
              },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Cited answer.' } },
              { type: 'content_block_stop', index: 0 },
              {
                type: 'message_delta',
                delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null },
                usage: {
                  ...toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(0, 8)),
                  input_tokens: null,
                },
              },
              { type: 'message_stop' },
            ]
          : [
              {
                type: 'message_start',
                message: {
                  id: 'msg_ws_1',
                  type: 'message',
                  role: 'assistant',
                  model: payload.model,
                  content: [],
                  stop_reason: null,
                  stop_details: null,
                  container: null,
                  diagnostics: null,
                  stop_sequence: null,
                  usage: createAnthropicMessagesUsage(20, 0),
                },
              },
              {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id: 'toolu_search_1',
                  name: 'web_search',
                  input: {},
                  caller: { type: 'direct' },
                },
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '{"query":"floway pipeline"}' },
              },
              { type: 'content_block_stop', index: 0 },
              {
                type: 'message_delta',
                delta: { container: null, stop_reason: 'tool_use', stop_details: null, stop_sequence: null },
                usage: {
                  ...toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(0, 9)),
                  input_tokens: null,
                },
              },
              { type: 'message_stop' },
            ];
        return {
          http: httpHead(200),
          outcome: {
            kind: 'stream',
            stream: streamFromItems<AnthropicMessagesStreamEventEx>(
              scope,
              events.map(value => ({ ok: true as const, value })),
            ),
          },
        };
      }),
    });

    const { anthropicMessagesHttp } = assembleThreeChatPipelines({
      plugins: [plugin],
      search: { localWebSearch },
    });
    installDumpStubs(initDumpStore, initDumpBroker);
    const apiKey = buildTestApiKey({ id: 'key_ws', dumpRetentionSeconds: 3600 });
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/messages', headers: [], bodyByteLength: 0, streamError: null },
      new Uint8Array(),
      Date.now(),
      () => {},
      false,
    );
    const { repo, services } = createTestGatewayServices({ apiKey, dump });
    await repo.webSearchConfig.save({
      ...DEFAULT_WEB_SEARCH_CONFIG,
      backend: 'tavily',
      tavily: { apiKey: 'tvly-test-key' },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_ws',
      modelId: 'claude-ws',
      endpoints: { anthropicMessages: {} },
      enabledFlags: ['anthropic-messages-web-search-shim'],
    });

    // Round 1: Active web search execution
    const h1 = createTestHost();
    const call1 = h1.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'claude-ws',
          max_tokens: 256,
          stream: false,
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }],
          messages: [{ role: 'user', content: 'Find floway docs' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res1 = await call1;
    expect(res1.http?.status).toBe(200);
    const msg1 = JSON.parse(await readBodyText(h1.host, res1.http?.body ?? null)) as {
      stop_reason: string;
      content: Array<{ type: string; id?: string; tool_use_id?: string; content?: Array<{ encrypted_content?: string }> }>;
      usage: { server_tool_use?: { web_search_requests: number } };
    };
    expect(msg1.stop_reason).toBe('pause_turn');
    expect(msg1.content.map(b => b.type)).toEqual([
      'redacted_thinking',
      'server_tool_use',
      'web_search_tool_result',
    ]);
    expect(msg1.content[1]?.id).toBe('srvtoolu_search_1');
    expect(msg1.usage.server_tool_use?.web_search_requests).toBe(1);
    expect(subRequestCalls).toHaveLength(1);
    expect(subRequestCalls[0]?.request).toEqual({
      kind: 'provider',
      query: {
        query: 'floway pipeline',
        allowedDomains: undefined,
        blockedDomains: undefined,
        userLocation: undefined,
      },
    });
    // Sub-request services are isolated (parent dump must NOT leak into sub-request)
    expect(subRequestCalls[0]?.hadDump).toBe(false);
    h1.host.discard(call1);
    h1.host.close();
    await h1.flushBackground();
    expect(h1.errors).toEqual([]);

    // Round 2: Replay owned web_search_tool_result -> decoded to tool_result + citation rewritten back to web_search_result_location
    const encryptedResult = encodeWebSearchResultPayload({
      content: [{ type: 'text', text: 'Floway pipeline v8 reference.' }],
    });
    const h2 = createTestHost();
    const call2 = h2.host.run(
      anthropicMessagesHttp,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'claude-ws',
          max_tokens: 256,
          stream: false,
          messages: [
            { role: 'user', content: 'Find floway docs' },
            {
              role: 'assistant',
              content: [
                { type: 'server_tool_use', id: 'srvtoolu_search_1', name: 'web_search', input: { query: 'floway pipeline' } },
                {
                  type: 'web_search_tool_result',
                  tool_use_id: 'srvtoolu_search_1',
                  content: [
                    {
                      type: 'web_search_result',
                      url: 'https://floway.example/docs',
                      title: 'Floway Docs',
                      encrypted_content: encryptedResult,
                      page_age: '1 day ago',
                    },
                  ],
                },
              ],
            },
          ],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res2 = await call2;
    expect(res2.http?.status).toBe(200);
    const msg2 = JSON.parse(await readBodyText(h2.host, res2.http?.body ?? null)) as {
      content: Array<{
        type: string;
        citations?: Array<{ type: string; url?: string; encrypted_index?: string }>;
      }>;
    };
    const textBlock = msg2.content.find(block => block.type === 'text');
    const citation = textBlock?.citations?.[0];
    expect(citation?.type).toBe('web_search_result_location');
    expect(citation?.url).toBe('https://floway.example/docs');
    expect(citation?.encrypted_index).toBe(encodeWebSearchCitationPayload({
      search_result_index: 0,
      start_block_index: 0,
      end_block_index: 0,
    }));
    // Upstream received rewritten tool_use + user tool_result search_result block
    expect(seenPayloads[1]?.messages[2]?.role).toBe('user');
    h2.host.discard(call2);
    h2.host.close();
    await h2.flushBackground();
    expect(h2.errors).toEqual([]);
  });

  test('cross-protocol translation targets OpenAI Chat Completions and Gemini GenerateContent and strips anthropic-beta', async () => {
    const seenHeaders: HttpHeaders[] = [];
    const plugin = createMockUpstreamPlugin('custom', {
      openaiChatCompletions: createMockUpstreamPipeline('openaiChatCompletions', async ({ headers, scope }) => {
        seenHeaders.push(headers);
        return {
          http: httpHead(200),
          outcome: {
            kind: 'stream',
            stream: streamFromItems<OpenAIChatCompletionsStreamEvent>(scope, [
              {
                ok: true,
                value: {
                  id: 'chatcmpl_tr',
                  object: 'chat.completion.chunk',
                  created: 1_700_000_000,
                  model: 'gpt-backend',
                  choices: [{ index: 0, delta: { content: 'via-openai' }, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
                },
              },
            ]),
          },
        };
      }),
      geminiGenerateContent: createMockUpstreamPipeline('geminiGenerateContent', async ({ headers, scope }) => {
        seenHeaders.push(headers);
        return {
          http: httpHead(200),
          outcome: {
            kind: 'stream',
            stream: streamFromItems<GeminiGenerateContentStreamEvent>(scope, [
              {
                ok: true,
                value: {
                  candidates: [
                    {
                      index: 0,
                      content: { role: 'model', parts: [{ text: 'via-gemini' }] },
                      finishReason: 'STOP',
                    },
                  ],
                  usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 5, totalTokenCount: 19 },
                },
              },
            ]),
          },
        };
      }),
    });

    const { anthropicMessagesHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_oa',
      modelId: 'gpt-backend',
      endpoints: { openaiChatCompletions: {} },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_gem',
      modelId: 'gemini-backend',
      endpoints: { geminiGenerateContent: {} },
    });

    for (const [model, expectedTarget, expectedText] of [
      ['gpt-backend', 'openaiChatCompletions', 'via-openai'],
      ['gemini-backend', 'geminiGenerateContent', 'via-gemini'],
    ] as const) {
      const h = createTestHost();
      const call = h.host.run(
        anthropicMessagesHttp,
        {
          'http.url': 'https://gateway.local/v1/messages',
          'http.method': 'POST',
          'http.headers': [
            ['content-type', 'application/json'],
            ['anthropic-beta', 'interleaved-thinking-2025-05-14'],
          ],
          'http.body': jsonBytes({
            model,
            max_tokens: 64,
            stream: false,
            messages: [{ role: 'user', content: 'hi' }],
          }),
          'serve.startedAt': Date.now(),
        },
        { services },
      );
      const res = await call;
      expect(res.http?.status).toBe(200);
      expect(res.candidate?.targetApi).toBe(expectedTarget);
      const body = JSON.parse(await readBodyText(h.host, res.http?.body ?? null)) as {
        content: Array<{ type: string; text?: string }>;
      };
      expect(body.content.find(block => block.type === 'text')?.text).toBe(expectedText);
      h.host.discard(call);
      h.host.close();
      await h.flushBackground();
      expect(h.errors).toEqual([]);
    }

    for (const headers of seenHeaders) {
      expect(headers.some(([name]) => name.toLowerCase() === 'anthropic-beta')).toBe(false);
    }
  });

  test('hosted-tools web search shim terminates immediately on in-band error without invoking search, and obeys abort-first on cancelled search', async () => {
    // 1. In-band error event before content_block_stop terminates iteration and never calls localWebSearch
    let searchCallsAfterError = 0;
    let tailDrainedAfterError = false;
    const localWebSearch1 = createMockLocalWebSearchEntry(async () => {
      searchCallsAfterError += 1;
      return { kind: 'provider', result: { type: 'ok', results: [] } };
    });
    const plugin1 = createMockUpstreamPlugin('custom', {
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ payload, scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError>(async function* () {
            yield {
              ok: true,
              value: {
                type: 'message_start',
                message: {
                  id: 'msg_err_ws',
                  type: 'message',
                  role: 'assistant',
                  model: payload.model,
                  content: [],
                  stop_reason: null,
                  stop_details: null,
                  container: null,
                  diagnostics: null,
                  stop_sequence: null,
                  usage: createAnthropicMessagesUsage(10, 0),
                },
              },
            };
            yield {
              ok: true,
              value: {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id: 'toolu_err_1',
                  name: 'web_search',
                  input: {},
                  caller: { type: 'direct' },
                },
              },
            };
            yield {
              ok: true,
              value: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '{"query":"never run"}' },
              },
            };
            yield {
              ok: true,
              value: {
                type: 'error',
                error: { type: 'overloaded_error', message: 'mid-search overload' },
              },
            };
            yield { ok: true, value: { type: 'content_block_stop', index: 0 } };
            tailDrainedAfterError = true;
          }),
        },
      })),
    });

    const { anthropicMessagesHttp: http1 } = assembleThreeChatPipelines({
      plugins: [plugin1],
      search: { localWebSearch: localWebSearch1 },
    });
    const { repo: repo1, services: services1 } = createTestGatewayServices();
    await repo1.webSearchConfig.save({
      ...DEFAULT_WEB_SEARCH_CONFIG,
      backend: 'tavily',
      tavily: { apiKey: 'tvly-test-key' },
    });
    await seedChatModel(repo1, {
      upstreamId: 'up_ws_err',
      modelId: 'claude-ws-err',
      endpoints: { anthropicMessages: {} },
      enabledFlags: ['anthropic-messages-web-search-shim'],
    });

    const h1 = createTestHost();
    const c1 = h1.host.run(
      http1,
      {
        'http.url': 'https://gateway.local/v1/messages',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'claude-ws-err',
          max_tokens: 128,
          stream: true,
          tools: [{ type: 'web_search_20250305', name: 'web_search' }],
          messages: [{ role: 'user', content: 'search' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services: services1 },
    );
    const r1 = await c1;
    const sse1 = await readBodyText(h1.host, r1.http?.body ?? null);
    expect(sse1).toContain('mid-search overload');
    expect(searchCallsAfterError).toBe(0);
    h1.host.discard(c1);
    h1.host.close();
    await h1.flushBackground();
    expect(tailDrainedAfterError).toBe(true);
    expect(h1.errors).toEqual([]);

    // 2. Abort-first when localWebSearch returns a provider error while parent signal aborts
    const h2 = createTestHost();
    const abortReason = new Error('client disconnected during search');
    const localWebSearch2 = createMockLocalWebSearchEntry(async () => {
      h2.controller.abort(abortReason);
      return {
        kind: 'provider',
        result: { type: 'error', errorCode: 'unavailable' },
      };
    });
    const plugin2 = createMockUpstreamPlugin('custom', {
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ payload, scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: streamFromItems<AnthropicMessagesStreamEventEx>(scope, [
            {
              ok: true,
              value: {
                type: 'message_start',
                message: {
                  id: 'msg_abort_ws',
                  type: 'message',
                  role: 'assistant',
                  model: payload.model,
                  content: [],
                  stop_reason: null,
                  stop_details: null,
                  container: null,
                  diagnostics: null,
                  stop_sequence: null,
                  usage: createAnthropicMessagesUsage(10, 0),
                },
              },
            },
            {
              ok: true,
              value: {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id: 'toolu_abort_1',
                  name: 'web_search',
                  input: {},
                  caller: { type: 'direct' },
                },
              },
            },
            {
              ok: true,
              value: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '{"query":"cancelled"}' },
              },
            },
            { ok: true, value: { type: 'content_block_stop', index: 0 } },
            { ok: true, value: { type: 'message_stop' } },
          ]),
        },
      })),
    });

    const { anthropicMessagesBody: body2 } = assembleThreeChatPipelines({
      plugins: [plugin2],
      search: { localWebSearch: localWebSearch2 },
    });
    const { repo: repo2, services: services2 } = createTestGatewayServices();
    await repo2.webSearchConfig.save({
      ...DEFAULT_WEB_SEARCH_CONFIG,
      backend: 'tavily',
      tavily: { apiKey: 'tvly-test-key' },
    });
    const c2 = h2.host.run(
      asEntry(body2),
      {
        'http.headers': [['content-type', 'application/json']],
        upstream: stubUpstreamSnapshot({ id: 'up_ws_abort', kind: 'custom' }),
        model: stubUpstreamModelSnapshot({
          id: 'claude-ws-abort',
          upstreamModelId: 'claude-ws-abort',
          enabledFlags: ['anthropic-messages-web-search-shim'],
        }),
        target: 'anthropicMessages',
        payload: {
          model: 'claude-ws-abort',
          max_tokens: 128,
          tools: [{ type: 'web_search_20250305', name: 'web_search' }],
          messages: [{ role: 'user', content: 'search' }],
        },
      },
      { services: services2 },
    );
    const r2 = await c2;
    expect(r2.outcome.kind).toBe('stream');
    let sawAbortCause: unknown;
    let sawProviderErrorResult = false;
    if (r2.outcome.kind === 'stream') {
      for await (const item of h2.host.read(r2.outcome.stream)) {
        if (!item.ok) {
          sawAbortCause = item.error.kind === 'abort' ? item.error.cause : undefined;
          break;
        }
        if (item.value.type === 'content_block_start' && item.value.content_block.type === 'web_search_tool_result') {
          sawProviderErrorResult = true;
        }
      }
    }
    expect(sawProviderErrorResult).toBe(false);
    expect(sawAbortCause).toBe(abortReason);
    h2.host.discard(c2);
    h2.host.close();
    await h2.flushBackground();
    expect(h2.errors).toEqual([]);
  });

  test('preserves response canary across ALL Anthropic Messages body stages including answerClaudeCodeProbe and hosted-tools', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ payload, scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: streamFromItems<AnthropicMessagesStreamEventEx>(
            scope,
            sampleAnthropicEvents(payload.model, 'canary-claude').map(value => ({ ok: true as const, value })),
          ),
        },
      })),
    });
    const egress = createAnthropicMessagesEgress([plugin]);
    const localWebSearch = createMockLocalWebSearchEntry(async () => ({
      kind: 'provider',
      result: { type: 'ok', results: [] },
    }));

    const space = chatFactsFor<'anthropicMessages'>();
    const canary = createResponseCanary(space);
    const entry = asEntry(canary.space.compose('test.anthropic.body-canary', {
      entry: chatBodyEntrySlots<'anthropicMessages'>(),
      exit: {
        ...chatBodyExitSlots<'anthropicMessages'>(),
        [canary.key]: optional<symbol>(),
      },
      stages: [
        answerClaudeCodeProbe,
        createAnthropicMessagesHostedToolsStage({ localWebSearch }),
        stripAnthropicMessagesBilling,
        disableAnthropicMessagesForcedToolReasoning,
        normalizeAnthropicMessagesEmptyToolsToolChoice,
        canary.inject,
      ],
      ending: routeAnthropicMessages,
      targets: {
        native: egress,
        openaiChatCompletions: createStubChatBody('openaiChatCompletions'),
        openaiResponses: createStubChatBody('openaiResponses'),
        geminiGenerateContent: createStubChatBody('geminiGenerateContent'),
      },
    }));

    const { services } = createTestGatewayServices();
    const { host, errors, flushBackground } = createTestHost();
    const call = host.run(
      entry,
      {
        'http.headers': [['content-type', 'application/json']],
        upstream: stubUpstreamSnapshot({ id: 'up_c', kind: 'custom' }),
        model: stubUpstreamModelSnapshot({ id: 'claude-canary', upstreamModelId: 'claude-canary' }),
        target: 'anthropicMessages',
        payload: {
          model: 'claude-canary',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hi' }],
        },
      },
      { services },
    );
    const result = await call;
    expect(result.http?.status).toBe(200);
    expect(result[canary.key]).toBe(canary.token);
    if (result.outcome.kind === 'stream') {
      for await (const _item of host.read(result.outcome.stream)) {
        // drain
      }
    }
    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
  });
});

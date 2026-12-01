import { describe, expect, test } from 'vitest';

import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
  chatHttpEntrySlots,
  chatHttpExitSlots,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createChatFailoverStage } from '../../../../../src/data-plane/pipelines/chat/common/stages/chat-failover.ts';
import { discoverChatCandidates } from '../../../../../src/data-plane/pipelines/chat/common/stages/discover-chat-candidates.ts';
import { createEnterChatBodyStage } from '../../../../../src/data-plane/pipelines/chat/common/stages/enter-body.ts';
import { createOpenAIChatCompletionsBody } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import { createOpenAIChatCompletionsEgress } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/egress.ts';
import { openaiChatCompletionsAffinityOutput } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/affinity-output.ts';
import { createBuildOpenAIChatCompletionsAttemptTargetsStage } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/build-attempt-targets.ts';
import { disableOpenAIChatCompletionsForcedToolReasoning } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/disable-reasoning-on-forced-tool-choice.ts';
import { encodeOpenAIChatCompletions } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/encode.ts';
import { includeOpenAIChatCompletionsUsage } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/include-usage.ts';
import { normalizeOpenAIChatCompletionsEmptyToolsToolChoice } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/normalize-empty-tools-tool-choice.ts';
import { parseOpenAIChatCompletions } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/parse.ts';
import { routeOpenAIChatCompletions } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/route.ts';
import { stripOpenAIChatCompletionsPromptCacheKey } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/stages/strip-prompt-cache-key.ts';
import { createTestGatewayServices, createTestHost, httpHead } from '../../common/helpers.ts';
import {
  anthropicTextEvents,
  assembleThreeChatPipelines,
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
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';

const makeChunk = (
  content: string,
  options?: {
    readonly finishReason?: 'stop' | null;
    readonly usage?: OpenAIChatCompletionsStreamEvent['usage'];
    readonly reasoningOpaque?: string;
  },
): OpenAIChatCompletionsStreamEvent => ({
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 1_700_000_000,
  model: 'gpt-test',
  choices: [
    {
      index: 0,
      delta: {
        ...(content.length > 0 ? { content } : {}),
        ...(options?.reasoningOpaque !== undefined ? { reasoning_opaque: options.reasoningOpaque } : {}),
      },
      finish_reason: options?.finishReason ?? null,
    },
  ],
  ...(options?.usage !== undefined ? { usage: options.usage } : {}),
});

describe('openaiChatCompletions pipeline', () => {
  test('native streaming emits SSE events, honors include_usage, emits [DONE] on clean EOF, and records billing/performance', async () => {
    const seenPayloads: OpenAIChatCompletionsPayloadEx[] = [];
    const plugin = createMockUpstreamPlugin('custom', {
      openaiChatCompletions: createMockUpstreamPipeline('openaiChatCompletions', async ({ payload, scope }) => {
        seenPayloads.push(payload);
        const stream = streamFromItems<OpenAIChatCompletionsStreamEvent>(scope, [
          {
            ok: true,
            value: makeChunk('Hel', {
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          },
          { ok: true, value: makeChunk('lo', { finishReason: 'stop' }) },
          {
            ok: true,
            value: {
              id: 'chatcmpl_1',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-test',
              choices: [],
              usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
            },
          },
        ]);
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
    });

    const { openaiChatCompletionsHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_openai',
      modelId: 'gpt-test',
      endpoints: { openaiChatCompletions: {} },
    });

    const { host, errors, flushBackground } = createTestHost();
    const call = host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-test',
          stream: true,
          messages: [{ role: 'user', content: 'Say hello' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const result = await call;

    expect(result.http?.status).toBe(200);
    expect(result.candidate?.upstream.id).toBe('up_openai');
    expect(result.candidate?.targetApi).toBeUndefined();

    // include-usage injects stream_options.include_usage: true upstream while client omitted it
    expect(seenPayloads[0]?.stream_options?.include_usage).toBe(true);

    const sseText = await readBodyText(host, result.http?.body ?? null);
    expect(sseText).toContain('"content":"Hel"');
    expect(sseText).toContain('"content":"lo"');
    // Client did not request include_usage, so usage-only trailing chunk is suppressed
    expect(sseText).not.toContain('"prompt_tokens":10');
    // Clean EOF appends [DONE]
    expect(sseText).toContain('data: [DONE]\n\n');

    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);

    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageMetric(usageRows[0], 'input_tokens')).toBe(10);
    expect(usageMetric(usageRows[0], 'output_tokens')).toBe(4);

    const perfRows = await repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]?.requests).toBe(1);
    expect(perfRows[0]?.errorsNoOutput).toBe(0);
    expect(perfRows[0]?.errorsWithOutput).toBe(0);
  });

  test('non-streaming collects chunks and records performance failure on 200 in-band error event', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      openaiChatCompletions: createMockUpstreamPipeline('openaiChatCompletions', async ({ payload, scope }) => {
        const triggerError = payload.messages.some(m => m.content === 'fail');
        const stream = streamFromItems<OpenAIChatCompletionsStreamEvent>(
          scope,
          triggerError
            ? [
                {
                  ok: true,
                  value: Object.assign(makeChunk(''), {
                    choices: [],
                    error: { message: 'Upstream exploded mid-stream', type: 'server_error' },
                  }),
                },
              ]
            : [
                { ok: true, value: makeChunk('Hello ') },
                { ok: true, value: makeChunk('world', { finishReason: 'stop' }) },
              ],
        );
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
    });

    const { openaiChatCompletionsHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_openai',
      modelId: 'gpt-test',
      endpoints: { openaiChatCompletions: {} },
    });

    // Successful non-streaming collection
    const h1 = createTestHost();
    const okCall = h1.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-test',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const okResult = await okCall;
    expect(okResult.http?.status).toBe(200);
    const okJson = JSON.parse(await readBodyText(h1.host, okResult.http?.body ?? null)) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(okJson.choices[0]?.message.content).toBe('Hello world');
    h1.host.discard(okCall);
    h1.host.close();
    await h1.flushBackground();
    expect(h1.errors).toEqual([]);

    // In-band 200 error event -> HTTP 502 + performance error recorded
    const h2 = createTestHost();
    const errCall = h2.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-test',
          stream: false,
          messages: [{ role: 'user', content: 'fail' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const errResult = await errCall;
    expect(errResult.http?.status).toBe(502);
    const errBody = await readBodyText(h2.host, errResult.http?.body ?? null);
    expect(errBody).toContain('Upstream exploded mid-stream');
    h2.host.discard(errCall);
    h2.host.close();
    await h2.flushBackground();
    expect(h2.errors).toEqual([]);

    const perfRows = await repo.performance.listAll();
    const totalErrors = perfRows.reduce((sum, row) => sum + row.errorsNoOutput + row.errorsWithOutput, 0);
    expect(totalErrors).toBe(1);

    // In-band error event with no prior usage must NOT bill a request; only the successful call is billed.
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.requests).toBe(1);
  });

  test('parse validation, body normalizers, role rewriting, alias rules, and exclusive cached-token normalization before metering', async () => {
    const captured: OpenAIChatCompletionsPayloadEx[] = [];
    const plugin = createMockUpstreamPlugin('custom', {
      openaiChatCompletions: createMockUpstreamPipeline('openaiChatCompletions', async ({ payload, scope }) => {
        captured.push(payload);
        const stream = streamFromItems<OpenAIChatCompletionsStreamEvent>(scope, [
          { ok: true, value: makeChunk('ok', { finishReason: 'stop' }) },
          {
            ok: true,
            value: {
              id: 'chatcmpl_exclusive',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-real',
              choices: [],
              usage: {
                prompt_tokens: 20,
                completion_tokens: 5,
                total_tokens: 125,
                prompt_tokens_details: { cached_tokens: 100 },
              },
            },
          },
        ]);
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
    });

    const { openaiChatCompletionsHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_norm',
      modelId: 'gpt-real',
      endpoints: { openaiChatCompletions: {} },
      enabledFlags: [
        'usage-exclusive-cached-tokens',
        'rewrite-system-to-developer',
        'disable-reasoning-on-forced-tool-choice',
        'empty-tools-tool-choice-none',
        'strip-prompt-cache-key',
      ],
    });
    await repo.modelAliases.insert({
      id: 'alias_1',
      name: 'gpt-alias',
      kind: 'chat',
      selection: 'first-available',
      displayName: null,
      visibleInModelsList: true,
      targets: [
        {
          target_model_id: 'gpt-real',
          rules: { reasoning: { effort: 'high' } },
        },
      ],
      announcedMetadata: null,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    // 1. Parse rejects null user with 400
    const hBad = createTestHost();
    const badCall = hBad.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-alias',
          user: null,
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

    // 2. Full stage pipeline: alias rules + role rewrite + strip prompt_cache_key + empty tools normalization + exclusive cache folding
    const hOk = createTestHost();
    const okCall = hOk.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-alias',
          stream: false,
          prompt_cache_key: 'cache-key-123',
          tools: [],
          tool_choice: 'auto',
          messages: [
            { role: 'system', content: 'Be helpful' },
            { role: 'user', content: 'hi' },
          ],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const okRes = await okCall;
    expect(okRes.http?.status).toBe(200);
    hOk.host.discard(okCall);
    hOk.host.close();
    await hOk.flushBackground();
    expect(hOk.errors).toEqual([]);

    expect(captured).toHaveLength(1);
    const upstreamPayload = captured[0]!;
    expect(upstreamPayload.messages[0]?.role).toBe('developer');
    expect(upstreamPayload.prompt_cache_key).toBeUndefined();
    expect(upstreamPayload.tools).toEqual([]);
    expect(upstreamPayload.tool_choice).toBe('none');
    expect(upstreamPayload.reasoning_effort).toBe('high');

    // 3. Forced tool_choice disables reasoning when disable-reasoning-on-forced-tool-choice is enabled
    const hForced = createTestHost();
    const forcedCall = hForced.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-real',
          stream: false,
          reasoning_effort: 'high',
          tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
          tool_choice: { type: 'function', function: { name: 'lookup' } },
          messages: [{ role: 'user', content: 'call lookup' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const forcedRes = await forcedCall;
    expect(forcedRes.http?.status).toBe(200);
    hForced.host.discard(forcedCall);
    hForced.host.close();
    await hForced.flushBackground();
    expect(hForced.errors).toEqual([]);
    expect(captured[1]?.reasoning_effort).toBe('none');

    // Exclusive cached tokens (20 uncached + 100 cached) folded into inclusive prompt_tokens=120 BEFORE metering,
    // so billable usage preserves uncached input_tokens=20 alongside input_cache_read_tokens=100.
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageMetric(usageRows[0], 'input_tokens')).toBe(40);
    expect(usageMetric(usageRows[0], 'input_cache_read_tokens')).toBe(200);
  });

  test('affinity wraps reasoning_opaque on turn 1 and prefers + unwraps the originating upstream on turn 2', async () => {
    const order: string[] = [];
    const seenOpaqueOnTurn2: Array<string | undefined> = [];

    const plugin = createMockUpstreamPlugin('custom', {
      openaiChatCompletions: createMockUpstreamPipeline('openaiChatCompletions', async ({ upstream, payload, scope }) => {
        order.push(upstream.id);
        const assistantMsg = payload.messages.find(m => m.role === 'assistant');
        if (assistantMsg !== undefined && 'reasoning_opaque' in assistantMsg && typeof assistantMsg.reasoning_opaque === 'string') {
          seenOpaqueOnTurn2.push(assistantMsg.reasoning_opaque);
        }
        const stream = streamFromItems<OpenAIChatCompletionsStreamEvent>(scope, [
          {
            ok: true,
            value: makeChunk(`from:${upstream.id}`, {
              finishReason: 'stop',
              reasoningOpaque: `raw-opaque-${upstream.id}`,
            }),
          },
        ]);
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
    });

    const { openaiChatCompletionsHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_a',
      modelId: 'gpt-aff',
      sortOrder: 0,
      endpoints: { openaiChatCompletions: {} },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_b',
      modelId: 'gpt-aff',
      sortOrder: 1,
      endpoints: { openaiChatCompletions: {} },
    });

    const h1 = createTestHost();
    const call1 = h1.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-aff',
          stream: false,
          messages: [{ role: 'user', content: 'turn 1' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res1 = await call1;
    expect(res1.http?.status).toBe(200);
    const json1 = JSON.parse(await readBodyText(h1.host, res1.http?.body ?? null)) as {
      choices: Array<{ message: { reasoning_opaque?: string } }>;
    };
    const wrappedOpaque = json1.choices[0]?.message.reasoning_opaque;
    expect(typeof wrappedOpaque).toBe('string');
    const firstUpstream = res1.candidate!.upstream.id;
    expect(wrappedOpaque).not.toBe(`raw-opaque-${firstUpstream}`);
    h1.host.discard(call1);
    h1.host.close();
    await h1.flushBackground();
    expect(h1.errors).toEqual([]);

    // Flip sortOrder so the OTHER upstream would win without affinity
    const otherUpstream = firstUpstream === 'up_a' ? 'up_b' : 'up_a';
    const existingOther = await repo.upstreams.getById(otherUpstream);
    await repo.upstreams.replace({
      previous: existingOther!,
      upstream: { ...existingOther!, sortOrder: -100 },
    });

    // Turn 2 with wrapped reasoning_opaque should still prefer firstUpstream and unwrap back to raw-opaque
    const h2 = createTestHost();
    const call2 = h2.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-aff',
          stream: false,
          messages: [
            { role: 'user', content: 'turn 1' },
            { role: 'assistant', content: 'reply', reasoning_opaque: wrappedOpaque },
            { role: 'user', content: 'turn 2' },
          ],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res2 = await call2;
    expect(res2.http?.status).toBe(200);
    expect(res2.candidate?.upstream.id).toBe(firstUpstream);
    expect(seenOpaqueOnTurn2).toEqual([`raw-opaque-${firstUpstream}`]);
    h2.host.discard(call2);
    h2.host.close();
    await h2.flushBackground();
    expect(h2.errors).toEqual([]);
  });

  test('cross-protocol translation targets Anthropic Messages and Gemini GenerateContent, strips anthropic-beta, and sanitizes malformed decode errors', async () => {
    const seenAnthropicHeaders: HttpHeaders[] = [];
    const plugin = createMockUpstreamPlugin('custom', {
      openaiChatCompletions: createMockUpstreamPipeline('openaiChatCompletions', async ({ payload, scope }) => {
        const prompt = payload.messages[0]?.content;
        if (prompt === 'malformed-native') {
          return {
            http: httpHead(200),
            outcome: {
              kind: 'stream',
              stream: streamFromItems<OpenAIChatCompletionsStreamEvent>(scope, [
                {
                  ok: false,
                  error: {
                    kind: 'protocol',
                    cause: new Error('malformed upstream SSE chunk'),
                    event: { id: 'raw-chunk', choices: [] },
                  },
                },
              ]),
            },
          };
        }
        return {
          http: httpHead(200),
          outcome: {
            kind: 'stream',
            stream: streamFromItems<OpenAIChatCompletionsStreamEvent>(scope, [
              { ok: true, value: makeChunk('partial-only', { finishReason: 'stop' }) },
            ]),
          },
        };
      }),
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ headers, model, payload, scope }) => {
        seenAnthropicHeaders.push(headers);
        if (JSON.stringify(payload.messages).includes('malformed-translated')) {
          return {
            http: httpHead(200),
            outcome: {
              kind: 'stream',
              stream: streamFromItems<AnthropicMessagesStreamEventEx>(scope, [
                {
                  ok: false,
                  error: {
                    kind: 'protocol',
                    cause: new Error('malformed anthropic SSE frame'),
                    event: { foreign: 'raw-anthropic-chunk' },
                    eventName: 'message_delta',
                  },
                },
              ]),
            },
          };
        }
        const stream = streamFromItems<AnthropicMessagesStreamEventEx>(
          scope,
          anthropicTextEvents(model.upstreamModelId, 'from-anthropic', {
            id: 'msg_tr_1',
            inputTokens: 12,
            outputTokens: 5,
          }).map(value => ({ ok: true as const, value })),
        );
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
      geminiGenerateContent: createMockUpstreamPipeline('geminiGenerateContent', async ({ scope }) => {
        const stream = streamFromItems<GeminiGenerateContentStreamEvent>(scope, [
          {
            ok: true,
            value: {
              candidates: [
                {
                  index: 0,
                  content: { role: 'model', parts: [{ text: 'from-gemini' }] },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 6, totalTokenCount: 21 },
            },
          },
        ]);
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
    });

    const { openaiChatCompletionsHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_native_err',
      modelId: 'gpt-native',
      endpoints: { openaiChatCompletions: {} },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_anthropic_only',
      modelId: 'claude-only',
      endpoints: { anthropicMessages: {} },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_gemini_only',
      modelId: 'gemini-only',
      endpoints: { geminiGenerateContent: {} },
    });

    // Chat Completions -> Anthropic Messages (also verifies anthropic-beta header is stripped)
    const h1 = createTestHost();
    const c1 = h1.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [
          ['content-type', 'application/json'],
          ['anthropic-beta', 'interleaved-thinking-2025-05-14'],
        ],
        'http.body': jsonBytes({
          model: 'claude-only',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const r1 = await c1;
    expect(r1.http?.status).toBe(200);
    expect(r1.candidate?.targetApi).toBe('anthropicMessages');
    const body1 = JSON.parse(await readBodyText(h1.host, r1.http?.body ?? null)) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(body1.choices[0]?.message.content).toBe('from-anthropic');
    expect(seenAnthropicHeaders[0]?.some(([k]) => k.toLowerCase() === 'anthropic-beta')).toBe(false);
    h1.host.discard(c1);
    h1.host.close();
    await h1.flushBackground();
    expect(h1.errors).toEqual([]);

    // Chat Completions -> Gemini GenerateContent
    const h2 = createTestHost();
    const c2 = h2.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gemini-only',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const r2 = await c2;
    expect(r2.http?.status).toBe(200);
    expect(r2.candidate?.targetApi).toBe('geminiGenerateContent');
    const body2 = JSON.parse(await readBodyText(h2.host, r2.http?.body ?? null)) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(body2.choices[0]?.message.content).toBe('from-gemini');
    h2.host.discard(c2);
    h2.host.close();
    await h2.flushBackground();
    expect(h2.errors).toEqual([]);

    // Streaming expectedChoices premature EOF (n: 2, only choice 0 finished) -> emits OpenAI error SSE, NOT [DONE]
    const h3 = createTestHost();
    const c3 = h3.host.run(
      openaiChatCompletionsHttp,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-native',
          stream: true,
          n: 2,
          messages: [{ role: 'user', content: 'two choices' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const r3 = await c3;
    const sse3 = await readBodyText(h3.host, r3.http?.body ?? null);
    expect(sse3).toContain('OpenAI Chat Completions stream ended before all choices finished.');
    expect(sse3).not.toContain('data: [DONE]');
    h3.host.discard(c3);
    h3.host.close();
    await h3.flushBackground();
    expect(h3.errors).toEqual([]);

    // Malformed upstream SSE decode error (native & translated) synthesizes OpenAI internal error, never leaking raw non-error chunk
    for (const [model, content, leakedMarker, expectedCause] of [
      ['gpt-native', 'malformed-native', 'raw-chunk', 'malformed upstream SSE chunk'],
      ['claude-only', 'malformed-translated', 'raw-anthropic-chunk', 'malformed anthropic SSE frame'],
    ] as const) {
      const hErr = createTestHost();
      const cErr = hErr.host.run(
        openaiChatCompletionsHttp,
        {
          'http.url': 'https://gateway.local/v1/chat/completions',
          'http.method': 'POST',
          'http.headers': [['content-type', 'application/json']],
          'http.body': jsonBytes({
            model,
            stream: true,
            messages: [{ role: 'user', content }],
          }),
          'serve.startedAt': Date.now(),
        },
        { services },
      );
      const rErr = await cErr;
      const sseErr = await readBodyText(hErr.host, rErr.http?.body ?? null);
      expect(sseErr).not.toContain(leakedMarker);
      expect(sseErr).toContain('"error"');
      expect(sseErr).toContain(expectedCause);
      hErr.host.discard(cErr);
      hErr.host.close();
      await hErr.flushBackground();
      expect(hErr.errors).toEqual([]);
    }

    const usageRows = await repo.usage.listAll();
    expect(usageRows.find(u => u.model === 'claude-only')).toBeDefined();
    expect(usageMetric(usageRows.find(u => u.model === 'claude-only'), 'input_tokens')).toBe(12);
    expect(usageMetric(usageRows.find(u => u.model === 'gemini-only'), 'input_tokens')).toBe(15);
  });

  test('preserves response canary across OpenAI Chat Completions HTTP, body, and route stages', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      openaiChatCompletions: createMockUpstreamPipeline('openaiChatCompletions', async ({ scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: streamFromItems<OpenAIChatCompletionsStreamEvent>(scope, [
            { ok: true, value: makeChunk('canary-ok', { finishReason: 'stop' }) },
          ]),
        },
      })),
    });
    const egress = createOpenAIChatCompletionsEgress([plugin]);

    // 1. Body stages + route canary
    const space = chatFactsFor<'openaiChatCompletions'>();
    const bodyCanary = createResponseCanary(space, 'openai-body-canary');
    const bodyEntry = asEntry(bodyCanary.space.compose('test.openai-chat.body-canary', {
      entry: chatBodyEntrySlots<'openaiChatCompletions'>(),
      exit: chatBodyExitSlots<'openaiChatCompletions'>(),
      stages: [
        bodyCanary.assert,
        includeOpenAIChatCompletionsUsage,
        disableOpenAIChatCompletionsForcedToolReasoning,
        normalizeOpenAIChatCompletionsEmptyToolsToolChoice,
        stripOpenAIChatCompletionsPromptCacheKey,
        bodyCanary.inject,
      ],
      ending: routeOpenAIChatCompletions,
      targets: {
        native: egress,
        anthropicMessages: createStubChatBody('anthropicMessages'),
        openaiResponses: createStubChatBody('openaiResponses'),
        geminiGenerateContent: createStubChatBody('geminiGenerateContent'),
      },
    }));

    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_c',
      modelId: 'gpt-canary',
      endpoints: { openaiChatCompletions: {} },
    });

    const hBody = createTestHost();
    const bodyCall = hBody.host.run(
      bodyEntry,
      {
        'http.headers': [['content-type', 'application/json']],
        upstream: stubUpstreamSnapshot({ id: 'up_c', kind: 'custom' }),
        model: stubUpstreamModelSnapshot({ id: 'gpt-canary', upstreamModelId: 'gpt-canary' }),
        target: 'openaiChatCompletions',
        payload: {
          model: 'gpt-canary',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        },
      },
      { services },
    );
    const bodyRes = await bodyCall;
    expect(bodyRes.http?.status).toBe(200);
    if (bodyRes.outcome.kind === 'stream') {
      for await (const _item of hBody.host.read(bodyRes.outcome.stream)) {
        // drain
      }
    }
    hBody.host.discard(bodyCall);
    hBody.host.close();
    await hBody.flushBackground();
    expect(hBody.errors).toEqual([]);

    // 2. HTTP pipeline stages canary (parse -> encode -> discover -> buildAttemptTargets -> failover -> affinityOutput -> canary.inject -> enterBody)
    const bodyPipeline = createOpenAIChatCompletionsBody({
      egress,
      targets: {
        anthropicMessages: createStubChatBody('anthropicMessages'),
        openaiResponses: createStubChatBody('openaiResponses'),
        geminiGenerateContent: createStubChatBody('geminiGenerateContent'),
      },
    });
    const httpCanary = createResponseCanary(space, 'openai-http-canary');
    const httpEntry = asEntry(httpCanary.space.compose('test.openai-chat.http-canary', {
      entry: chatHttpEntrySlots(),
      exit: {
        ...chatHttpExitSlots(),
        [httpCanary.key]: optional<symbol>(),
      },
      stages: [
        parseOpenAIChatCompletions,
        encodeOpenAIChatCompletions,
        discoverChatCandidates,
        createBuildOpenAIChatCompletionsAttemptTargetsStage([plugin]),
        createChatFailoverStage('openaiChatCompletions'),
        openaiChatCompletionsAffinityOutput,
        httpCanary.inject,
      ],
      ending: createEnterChatBodyStage('openaiChatCompletions'),
      targets: { body: bodyPipeline },
    }));

    const hHttp = createTestHost();
    const httpCall = hHttp.host.run(
      httpEntry,
      {
        'http.url': 'https://gateway.local/v1/chat/completions',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-canary',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const httpRes = await httpCall;
    expect(httpRes.http?.status).toBe(200);
    expect(httpRes[httpCanary.key]).toBe(httpCanary.token);
    hHttp.host.discard(httpCall);
    hHttp.host.close();
    await hHttp.flushBackground();
    expect(hHttp.errors).toEqual([]);
  });
});

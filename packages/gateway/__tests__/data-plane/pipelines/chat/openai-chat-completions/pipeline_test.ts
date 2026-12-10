import { describe, expect, it } from 'vitest';

import { createAnthropicMessagesBody } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/index.ts';
import {
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../../../../../src/data-plane/pipelines/chat/common/index.ts';
import {
  createOpenAIChatCompletionsBody,
  createOpenAIChatCompletionsEntries,
} from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/index.ts';
import {
  normalizeVendorDeepSeekOutbound,
  normalizeVendorMistralOutbound,
  normalizeVendorQwenOutbound,
} from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/lib/shape.ts';
import {
  gatewayBodySpace,
  type GatewayCoreResponse,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../../../src/data-plane/pipelines/common/index.ts';
import { serializeBufferedHttpResponseBody } from '../../../../../src/data-plane/pipelines/common/lib/http-body.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import type { InMemoryRepo } from '../../../../repo/memory.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  createTestPipelineEnv,
  makeTestUpstreamModel,
} from '../../common/test-fixtures.ts';
import {
  carryResources,
  compose,
  createHostScope,
  createStream,
  defineTerminal,
  ok,
  optional,
  required,
  service,
  type CompiledPipeline,
  type HttpHeaders,
  type LogEntry,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { serializeSseFrame, type HttpRequestBody } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  inboundHttpHeadersSpace,
  OPTIONAL_FLAG_IDS,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type FlagDefaults,
  type UpstreamModel,
  type UpstreamOpMap,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamPipelineRequest,
  type UpstreamPipelineResponse,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();
const jsonBody = (value: unknown): HttpRequestBody => ({ kind: 'json', value });

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_chat_1',
  kind: 'custom',
  name: 'Chat Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 120,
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

const stubUnreachableAnthropicBody = (): ChatBodyPipeline<'anthropicMessages'> =>
  compose({
    name: 'test:stub-peer:anthropicMessages',
    spaces: [gatewayBodySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      defineTerminal({
        name: 'test:stub-peer:anthropicMessages',
        response: {
          response: required<GatewayCoreResponse<'anthropicMessages'>['response']>(),
          'outbound.http.head': required<GatewayCoreResponse<'anthropicMessages'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async () => {
          throw new Error('Unexpected call to stub peer anthropicMessages');
        },
      }),
    ],
  });

const stubUnreachableGeminiBody = (): ChatBodyPipeline<'geminiGenerateContent'> =>
  compose({
    name: 'test:stub-peer:geminiGenerateContent',
    spaces: [gatewayBodySpace, protocolOpSpaces.geminiGenerateContent],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      defineTerminal({
        name: 'test:stub-peer:geminiGenerateContent',
        response: {
          response: required<GatewayCoreResponse<'geminiGenerateContent'>['response']>(),
          'outbound.http.head': required<GatewayCoreResponse<'geminiGenerateContent'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async () => {
          throw new Error('Unexpected call to stub peer geminiGenerateContent');
        },
      }),
    ],
  });

const stubUnreachableOpenAIResponsesBody = (): ChatBodyPipeline<'openaiResponses'> =>
  compose({
    name: 'test:stub-peer:openaiResponses',
    spaces: [gatewayBodySpace, protocolOpSpaces.openaiResponses],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      defineTerminal({
        name: 'test:stub-peer:openaiResponses',
        response: {
          response: required<GatewayCoreResponse<'openaiResponses'>['response']>(),
          'outbound.http.head': required<GatewayCoreResponse<'openaiResponses'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async () => {
          throw new Error('Unexpected call to stub peer openaiResponses');
        },
      }),
    ],
  });

const makeStubPeerBodies = (overrides: Partial<ChatPeerBodies> = {}): ChatPeerBodies => ({
  openaiChatCompletions: () => { throw new Error('self peer should not be called'); },
  anthropicMessages: overrides.anthropicMessages ?? stubUnreachableAnthropicBody,
  geminiGenerateContent: overrides.geminiGenerateContent ?? stubUnreachableGeminiBody,
  openaiResponses: overrides.openaiResponses ?? stubUnreachableOpenAIResponsesBody,
});

const EMPTY_DEFAULT_FLAGS = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

const makePlugin = (kind: UpstreamPlugin['kind'], pipelines: UpstreamPipelineMap): UpstreamPlugin => ({
  kind,
  defaultFlags: EMPTY_DEFAULT_FLAGS,
  pipelines,
  getModels: async () => [],
});

const upstreamStagePipelines = {
  openaiChatCompletions: (
    handler: (
      req: UpstreamPipelineRequest<'openaiChatCompletions'>,
      scope: StageScope<UpstreamServices>,
    ) => Promise<UpstreamPipelineResponse<'openaiChatCompletions'>>,
  ): UpstreamPipeline<'openaiChatCompletions', UpstreamServices> =>
    compose({
      name: 'test:upstream:openaiChatCompletions',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiChatCompletions],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        defineTerminal({
          name: 'test:upstream:openaiChatCompletions',
          services: service<UpstreamServices>(),
          request: {
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModel>(),
            payload: required<UpstreamOpMap['openaiChatCompletions']['request']['payload']>(),
            'inbound.http.headers': required<HttpHeaders>(),
          },
          response: {
            response: required<UpstreamPipelineResponse<'openaiChatCompletions'>['response']>(),
            'outbound.http.head': required<UpstreamPipelineResponse<'openaiChatCompletions'>['outbound.http.head']>(),
            'outbound.http.dialStartedAt': optional<number>(),
          },
          execute: async (req, scope) => await handler(req, scope),
        }),
      ],
    }),
  anthropicMessages: (
    handler: (
      req: UpstreamPipelineRequest<'anthropicMessages'>,
      scope: StageScope<UpstreamServices>,
    ) => Promise<UpstreamPipelineResponse<'anthropicMessages'>>,
  ): UpstreamPipeline<'anthropicMessages', UpstreamServices> =>
    compose({
      name: 'test:upstream:anthropicMessages',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.anthropicMessages],
      request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        defineTerminal({
          name: 'test:upstream:anthropicMessages',
          services: service<UpstreamServices>(),
          request: {
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModel>(),
            payload: required<UpstreamOpMap['anthropicMessages']['request']['payload']>(),
            anthropicBeta: required<readonly string[]>(),
            'inbound.http.headers': required<HttpHeaders>(),
          },
          response: {
            response: required<UpstreamPipelineResponse<'anthropicMessages'>['response']>(),
            'outbound.http.head': required<UpstreamPipelineResponse<'anthropicMessages'>['outbound.http.head']>(),
            'outbound.http.dialStartedAt': optional<number>(),
          },
          execute: async (req, scope) => await handler(req, scope),
        }),
      ],
    }),
};

const runHttpEntry = async (
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  services: GatewayServices,
  request: {
    readonly headers?: HttpHeaders;
    readonly body: HttpRequestBody;
  },
  options: { readonly logs?: LogEntry[] } = {},
) => {
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: p => { bg.push(p); },
    ...(options.logs !== undefined ? { onLog: logEntry => { options.logs!.push(logEntry); } } : {}),
  });
  const call = host.run(entry, {
    'inbound.http.url': 'http://localhost/v1/chat/completions',
    'inbound.http.method': 'POST',
    'inbound.http.headers': request.headers ?? [['content-type', 'application/json']],
    'inbound.http.body': request.body,
  }, services);

  const res = await call;
  let bodyText: string;
  const body = res['inbound.http.body'];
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
  return {
    status: res['inbound.http.head'].status,
    headers: res['inbound.http.head'].headers,
    bodyText,
  };
};

describe('chat/openai-chat-completions pipeline', () => {
  it('rejects null prompt_cache_options/user with 400 and enforces includeUsageChunk on streaming SSE', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'gpt-5', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const observedPayloads: OpenAIChatCompletionsPayloadEx[] = [];
    const plugin = makePlugin('custom', {
      openaiChatCompletions: upstreamStagePipelines.openaiChatCompletions(async (req, scope) => {
        observedPayloads.push(req.payload as OpenAIChatCompletionsPayloadEx);
        const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({
            id: 'chatcmpl_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-5',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }],
          });
          // Upstream attaches usage to a non-empty choice chunk; normalize-usage must split it onto choices:[].
          yield ok({
            id: 'chatcmpl_1',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-5',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_cache_hit_tokens: 8, reasoning_tokens: 2 } as never,
          });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createOpenAIChatCompletionsEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    for (const field of ['prompt_cache_options', 'user'] as const) {
      const bad = await runHttpEntry(entries.generate, env.services, {
        body: jsonBody({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }], [field]: null }),
      });
      expect(bad.status).toBe(400);
      expect(JSON.parse(bad.bodyText)).toEqual({
        error: {
          message: `Invalid '${field}': expected ${field === 'user' ? 'a string' : 'an object'} when present.`,
          type: 'invalid_request_error',
          param: field,
          code: null,
        },
      });
    }

    // Without stream_options.include_usage: upstream still receives include_usage: true, client does NOT see choices:[], billing still records usage!
    const withoutUsage = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(withoutUsage.status).toBe(200);
    expect('model' in (observedPayloads[0] as unknown as Record<string, unknown>)).toBe(false);
    expect(observedPayloads[0]?.stream_options?.include_usage).toBe(true);
    expect(withoutUsage.bodyText).not.toContain('"choices":[]');
    expect(withoutUsage.bodyText).toContain('data: [DONE]');

    // With stream_options.include_usage: true: client receives normalized nested usage chunk.
    const withUsage = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'gpt-5', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(withUsage.status).toBe(200);
    expect(withUsage.bodyText).toContain('"choices":[]');
    expect(withUsage.bodyText).toContain('"cached_tokens":8');
    expect(withUsage.bodyText).toContain('"reasoning_tokens":2');

    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    // 2 calls aggregated into same hour bucket: 2 * (12 bare input + 8 cache read + 5 output)
    expect(tokenCountsFromUsage(usageRows[0]!)).toEqual({
      input: 24,
      input_cache_read: 16,
      output: 10,
    });
  });

  it('preserves foldsExclusiveCacheTokens fail-loud RangeError when usage-exclusive-cached-tokens contradicts total_tokens', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'gpt-exclusive',
        endpoints: { openaiChatCompletions: {} },
        enabledFlags: ['usage-exclusive-cached-tokens'],
      }),
    ]);

    const plugin = makePlugin('custom', {
      openaiChatCompletions: upstreamStagePipelines.openaiChatCompletions(async (_req, scope) => {
        const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({
            id: 'chatcmpl_bad',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-exclusive',
            choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
          });
          // Inclusive total (100 + 20 = 120) contradicts enabled `usage-exclusive-cached-tokens` flag -> MUST throw RangeError!
          yield ok({
            id: 'chatcmpl_bad',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'gpt-exclusive',
            choices: [],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 } },
          });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createOpenAIChatCompletionsEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    // Non-streaming: stream panic propagates out of collectStream as stage panic (RangeError).
    await expect(runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'gpt-exclusive', messages: [{ role: 'user', content: 'hi' }] }),
    })).rejects.toThrow(RangeError);

    // Streaming: mid-stream RangeError caught by encode-http, logged, and rendered as SSE error frame.
    const logs: LogEntry[] = [];
    const sseRes = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({ model: 'gpt-exclusive', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    }, { logs });
    expect(sseRes.status).toBe(200);
    expect(sseRes.bodyText).toContain('usage-exclusive-cached-tokens is enabled');
    expect(logs.some(entry => entry.level === 'error')).toBe(true);

    const panicResp = entries.panicResponse(new RangeError('exclusive mismatch'));
    expect(panicResp.status).toBe(502);
  });

  it('applies vendor normalizers (DeepSeek, Qwen, Mistral), role compatibility, prompt_cache_key strip, and affinity round-trip', async () => {
    // Pure unit checks for Qwen & Mistral normalizers
    const qwenOut = normalizeVendorQwenOutbound({
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'none',
    }) as unknown as Record<string, unknown>;
    expect(qwenOut.reasoning_effort).toBeUndefined();
    expect(qwenOut.enable_thinking).toBe(false);

    const mistralOut = normalizeVendorMistralOutbound({
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 512,
      metadata: { user_id: 'secret' },
      stream_options: { include_usage: true, continuous_usage_stats: true },
    }) as unknown as Record<string, unknown>;
    expect(mistralOut.max_tokens).toBe(512);
    expect(mistralOut.max_completion_tokens).toBeUndefined();
    expect(mistralOut.metadata).toBeUndefined();
    expect(mistralOut.stream_options).toEqual({ include_usage: true });

    const deepseekOut = normalizeVendorDeepSeekOutbound({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, reasoning_text: 'thought', reasoning_opaque: 'drop-me' } as never,
      ],
      reasoning_effort: 'none',
      response_format: { type: 'json_schema', json_schema: { name: 's', schema: {} } },
    }) as unknown as Record<string, unknown>;
    expect(deepseekOut.thinking).toEqual({ type: 'disabled' });
    expect(deepseekOut.response_format).toEqual({ type: 'json_object' });
    expect((deepseekOut.messages as Array<Record<string, unknown>>)[1]).toEqual({
      role: 'assistant',
      content: null,
      reasoning_content: 'thought',
    });

    // Composed pipeline check: DeepSeek inbound reasoning_content -> reasoning_text + affinity round-trip + role compat + strip-prompt-cache-key
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_ds_a', sortOrder: 0 }), [
      makeTestUpstreamModel({
        id: 'deepseek-r1',
        endpoints: { openaiChatCompletions: {} },
        enabledFlags: [
          'vendor-deepseek',
          'strip-prompt-cache-key',
          'disable-reasoning-on-forced-tool-choice',
          'rewrite-developer-to-system',
          'rewrite-mid-conv-system-to-user',
        ],
      }),
    ]);
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_ds_b', sortOrder: 1 }), [
      makeTestUpstreamModel({ id: 'deepseek-r1', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const observed: Array<{ upstreamId: string; payload: OpenAIChatCompletionsPayloadEx }> = [];
    const plugin = makePlugin('custom', {
      openaiChatCompletions: upstreamStagePipelines.openaiChatCompletions(async (req, scope) => {
        observed.push({ upstreamId: req.upstream.id, payload: req.payload as OpenAIChatCompletionsPayloadEx });
        const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({
            id: 'chatcmpl_ds',
            object: 'chat.completion.chunk' as const,
            created: 1,
            model: 'deepseek-r1',
            choices: [{
              index: 0,
              delta: { reasoning_content: 'chain-of-thought', content: 'answer', reasoning_opaque: 'op_1' } as never,
              finish_reason: 'stop',
            }],
          });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const entries = createOpenAIChatCompletionsEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const turn1 = await runHttpEntry(entries.generate, env.services, {
      body: jsonBody({
        model: 'deepseek-r1',
        prompt_cache_key: 'should-strip',
        tool_choice: 'required',
        messages: [
          { role: 'developer', content: 'lead' },
          { role: 'user', content: 'hi' },
          { role: 'system', content: 'mid' },
        ],
      }),
    });
    expect(turn1.status).toBe(200);
    expect((observed[0]?.payload as unknown as Record<string, unknown>).prompt_cache_key).toBeUndefined();
    expect((observed[0]?.payload as unknown as Record<string, unknown>).thinking).toEqual({ type: 'disabled' });
    expect(observed[0]?.payload.messages.map(m => m.role)).toEqual(['system', 'user', 'user']);

    const turn1Body = JSON.parse(turn1.bodyText) as {
      choices: Array<{ message: { reasoning_text?: string; reasoning_opaque?: string } }>;
    };
    expect(turn1Body.choices[0]?.message.reasoning_text).toBe('chain-of-thought');
    expect(turn1Body.choices[0]?.message.reasoning_opaque).toBeDefined();
    expect(turn1Body.choices[0]?.message.reasoning_opaque).not.toBe('op_1');
  });

  it('translates OpenAI Chat Completions through Anthropic Messages peer body without leaking anthropic-beta', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_anth_target' }), [
      makeTestUpstreamModel({ id: 'claude-via-chat', endpoints: { anthropicMessages: {} } }),
    ]);

    let observedBeta: readonly string[] | undefined;
    const plugin = makePlugin('custom', {
      anthropicMessages: upstreamStagePipelines.anthropicMessages(async (req, scope) => {
        observedBeta = req.anthropicBeta;
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({
            type: 'message_start',
            message: {
              id: 'msg_tr_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-via-chat',
              content: [],
              stop_reason: null,
              stop_details: null,
              container: null,
              diagnostics: null,
              stop_sequence: null,
              usage: {
                input_tokens: 9,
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
          yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'from claude' } });
          yield ok({ type: 'content_block_stop', index: 0 });
          yield ok({
            type: 'message_delta',
            delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null },
            usage: { input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens_details: null, server_tool_use: null, output_tokens: 3 },
          });
          yield ok({ type: 'message_stop' });
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: carryResources(ok(stream), stream),
        };
      }),
    });

    const bodies = {} as {
      anthropic: ChatBodyPipeline<'anthropicMessages'>;
      chat: ChatBodyPipeline<'openaiChatCompletions'>;
    };
    const peerBodies: ChatPeerBodies = {
      anthropicMessages: () => bodies.anthropic,
      openaiChatCompletions: () => bodies.chat,
      geminiGenerateContent: stubUnreachableGeminiBody,
      openaiResponses: stubUnreachableOpenAIResponsesBody,
    };
    bodies.anthropic = createAnthropicMessagesBody({ plugins: [plugin], peerBodies });
    bodies.chat = createOpenAIChatCompletionsBody({ plugins: [plugin], peerBodies });

    const entries = createOpenAIChatCompletionsEntries({
      plugins: [plugin],
      peerBodies,
      body: bodies.chat,
    });

    const res = await runHttpEntry(entries.generate, env.services, {
      headers: [['content-type', 'application/json'], ['anthropic-beta', 'must-not-leak']],
      body: jsonBody({ model: 'claude-via-chat', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    expect(observedBeta).toEqual([]);
    const parsed = JSON.parse(res.bodyText) as { choices: Array<{ message: { content: string } }> };
    expect(parsed.choices[0]?.message.content).toBe('from claude');
    const usage = await env.repo.usage.listAll();
    expect(usage).toHaveLength(1);
    expect(tokenCountsFromUsage(usage[0]!)).toEqual({ input: 9, output: 3 });
  });
});

import { describe, expect, it } from 'vitest';

import { createAnthropicMessagesBody } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/index.ts';
import {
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
} from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/shape.ts';
import {
  gatewayCoreSpaces,
  type GatewayChatCoreOpRequest,
  type GatewayCoreOpResponse,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../../../../src/data-plane/pipelines/common/index.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import type { InMemoryRepo } from '../../../../repo/memory.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  createTestPipelineEnv,
  makeTestUpstreamModel,
  type makeTestUpstreamSnapshot,
} from '../../common/test-fixtures.ts';
import {
  createHostScope,
  createStream,
  isStream,
  ok,
  type CompiledPipeline,
  type HttpHeaders,
  type LogEntry,
  type Result,
  type Space,
  type StageScope,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  encodeJsonBody,
  OPTIONAL_FLAG_IDS,
  streamOutcome,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type AnthropicMessagesUpstreamPayload,
  type FlagDefaults,
  type UpstreamOp,
  type UpstreamOpSpace,
  type UpstreamOutcome,
  type UpstreamPipelineMap,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamServices,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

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

const stubUnreachablePeerBody = <Op extends 'anthropicMessages' | 'geminiGenerateContent' | 'openaiResponses'>(
  op: Op,
  space: Space<GatewayChatCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices>,
): ChatBodyPipeline<Op> =>
  space.compose(`test:stub-peer:${op}`, {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      space.stage.terminal({
        name: `test:stub-peer:${op}`,
        request: CHAT_BODY_REQUEST,
        response: CHAT_BODY_RESPONSE,
        execute: async () => {
          throw new Error(`Unexpected call to stub peer ${op}`);
        },
      }),
    ],
  });

const makeStubPeerBodies = (overrides: Partial<ChatPeerBodies> = {}): ChatPeerBodies => ({
  openaiChatCompletions: () => { throw new Error('self peer should not be called'); },
  anthropicMessages: overrides.anthropicMessages
    ?? (() => stubUnreachablePeerBody('anthropicMessages', gatewayCoreSpaces.anthropicMessages)),
  geminiGenerateContent: overrides.geminiGenerateContent
    ?? (() => stubUnreachablePeerBody('geminiGenerateContent', gatewayCoreSpaces.geminiGenerateContent)),
  openaiResponses: overrides.openaiResponses
    ?? (() => stubUnreachablePeerBody('openaiResponses', gatewayCoreSpaces.openaiResponses)),
});

const EMPTY_DEFAULT_FLAGS = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

const makePlugin = (kind: UpstreamPlugin['kind'], pipelines: UpstreamPipelineMap): UpstreamPlugin => ({
  kind,
  defaultFlags: EMPTY_DEFAULT_FLAGS,
  pipelines,
  getModels: async () => [],
  runScheduledTask: async () => {},
});

const makeUpstreamStagePipeline = <Op extends UpstreamOp>(
  op: Op,
  handler: (
    req: {
      readonly 'http.headers': HttpHeaders;
      readonly upstream: ReturnType<typeof makeTestUpstreamSnapshot>;
      readonly model: ReturnType<typeof makeTestUpstreamModel>;
      readonly payload: unknown;
    },
    scope: StageScope<UpstreamServices>,
  ) => Promise<{
    readonly http: import('@floway-dev/upstream').HttpResponseHead | null;
    readonly outcome: UpstreamOutcome<Op>;
    readonly usageModelKey?: string;
  }>,
) => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  return space.compose(`test:upstream:${op}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      space.stage.terminal({
        name: `test:upstream:${op}`,
        request: UPSTREAM_PIPELINE_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        execute: async (req, scope) => await handler(req as never, scope),
      }),
    ],
  });
};

const runHttpEntry = async (
  entry: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, import('../../../../../src/data-plane/pipelines/common/index.ts').GatewayServices>,
  services: import('../../../../../src/data-plane/pipelines/common/index.ts').GatewayServices,
  request: {
    readonly headers?: HttpHeaders;
    readonly body: Uint8Array | null;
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
    'http.url': 'http://localhost/v1/chat/completions',
    'http.method': 'POST',
    'http.headers': request.headers ?? [['content-type', 'application/json']],
    'http.body': request.body,
  }, services);

  const res = await call;
  let bodyBytes: Uint8Array;
  if (isStream(res['http.body'])) {
    const chunks: Uint8Array[] = [];
    for await (const item of host.open(res['http.body'])) {
      if (item.ok) chunks.push(item.value);
    }
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    bodyBytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bodyBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    bodyBytes = res['http.body'] ?? new Uint8Array(0);
  }
  host.cancel(call);
  host.close();
  await Promise.allSettled(bg);
  return {
    status: res['http.status'],
    headers: res['http.headers'],
    bodyText: textDecoder.decode(bodyBytes),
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
      openaiChatCompletions: makeUpstreamStagePipeline('openaiChatCompletions', async (req, scope) => {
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
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: streamOutcome(stream) };
      }),
    });

    const entries = createOpenAIChatCompletionsEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    for (const field of ['prompt_cache_options', 'user'] as const) {
      const bad = await runHttpEntry(entries.generate, env.services, {
        body: encodeJsonBody({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }], [field]: null }),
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
      body: encodeJsonBody({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(withoutUsage.status).toBe(200);
    expect(observedPayloads[0]?.stream_options?.include_usage).toBe(true);
    expect(withoutUsage.bodyText).not.toContain('"choices":[]');
    expect(withoutUsage.bodyText).toContain('data: [DONE]');

    // With stream_options.include_usage: true: client receives normalized nested usage chunk.
    const withUsage = await runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({ model: 'gpt-5', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] }),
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
      openaiChatCompletions: makeUpstreamStagePipeline('openaiChatCompletions', async (_req, scope) => {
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
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: streamOutcome(stream) };
      }),
    });

    const entries = createOpenAIChatCompletionsEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    // Non-streaming: stream panic propagates out of collectStream as stage panic (RangeError).
    await expect(runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({ model: 'gpt-exclusive', messages: [{ role: 'user', content: 'hi' }] }),
    })).rejects.toThrow(RangeError);

    // Streaming: mid-stream RangeError caught by encode-http, logged, and rendered as SSE error frame.
    const logs: LogEntry[] = [];
    const sseRes = await runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({ model: 'gpt-exclusive', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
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
      model: 'qwen-max',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'none',
    }) as unknown as Record<string, unknown>;
    expect(qwenOut.reasoning_effort).toBeUndefined();
    expect(qwenOut.enable_thinking).toBe(false);

    const mistralOut = normalizeVendorMistralOutbound({
      model: 'mistral-large',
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
      model: 'deepseek-reasoner',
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
      openaiChatCompletions: makeUpstreamStagePipeline('openaiChatCompletions', async (req, scope) => {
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
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: streamOutcome(stream) };
      }),
    });

    const entries = createOpenAIChatCompletionsEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const turn1 = await runHttpEntry(entries.generate, env.services, {
      body: encodeJsonBody({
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
      anthropicMessages: makeUpstreamStagePipeline('anthropicMessages', async (req, scope) => {
        observedBeta = (req.payload as AnthropicMessagesUpstreamPayload).anthropicBeta;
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
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: streamOutcome(stream) };
      }),
    });

    const bodies = {} as {
      anthropic: ChatBodyPipeline<'anthropicMessages'>;
      chat: ChatBodyPipeline<'openaiChatCompletions'>;
    };
    const peerBodies: ChatPeerBodies = {
      anthropicMessages: () => bodies.anthropic,
      openaiChatCompletions: () => bodies.chat,
      geminiGenerateContent: () => stubUnreachablePeerBody('geminiGenerateContent', gatewayCoreSpaces.geminiGenerateContent),
      openaiResponses: () => stubUnreachablePeerBody('openaiResponses', gatewayCoreSpaces.openaiResponses),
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
      body: encodeJsonBody({ model: 'claude-via-chat', messages: [{ role: 'user', content: 'hi' }] }),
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

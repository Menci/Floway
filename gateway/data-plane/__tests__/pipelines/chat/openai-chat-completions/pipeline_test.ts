import { describe, expect, it } from 'vitest';

import {
  applyOpenAIChatDisableThinkingStyle,
  applyOpenAIChatRoleCompatibility,
  applyOpenAIChatStrictFieldWhitelist,
  shapeOpenAIChatCompletionsRequestPayload,
} from '../../../../src/pipelines/chat/openai-chat-completions/lib/shape.ts';
import {
  type CompiledGatewayHttpRoute,
  type GatewayServices,
  type InboundHttpRequestBody,
} from '../../../../src/pipelines/common/index.ts';
import { getCompiledHttpRoute } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestUpstreamModel,
  rawHttpBodyFromInboundBody,
  readInboundHttpResponseText,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import type { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { saveUpstreamForTest, tokenCountsFromUsage } from '@floway-dev/gateway-repo/testing';
import { HttpTransportError } from '@floway-dev/http';
import type { TextValue } from '@floway-dev/json-shared';
import {
  createHostScope,
  createStream,
  ok,
  type HttpHeaders,
  type LogEntry,
  type Result,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsMessageEx,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  protocolError,
  type OperationStreamError,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const jsonBody = (value: unknown): InboundHttpRequestBody => ({ kind: 'json', value });

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_chat_1',
  kind: 'custom',
  name: 'Chat Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  optionOverrides: {},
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

const runHttpEntry = async (
  compiled: CompiledGatewayHttpRoute,
  services: GatewayServices,
  request: {
    readonly headers?: HttpHeaders;
    readonly body: InboundHttpRequestBody;
  },
  options: { readonly logs?: LogEntry[] } = {},
) => {
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: p => { bg.push(p); },
    ...(options.logs !== undefined ? { onLog: logEntry => { options.logs!.push(logEntry); } } : {}),
  });
  const call = host.run(compiled.entry, {
    'inbound.http.url': 'http://localhost/v1/chat/completions',
    'inbound.http.method': 'POST',
    'inbound.http.headers': request.headers ?? [['content-type', 'application/json']],
    'inbound.http.raw': rawHttpBodyFromInboundBody(host, request.body),
  }, services);

  const res = await call;
  const { head, body } = res['inbound.http.response'];
  const bodyText = await readInboundHttpResponseText(host, body);
  host.cancel(call);
  host.close();
  await Promise.allSettled(bg);
  return {
    status: head.status,
    headers: head.headers,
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
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (req, scope) => {
          observedPayloads.push(req.payload as OpenAIChatCompletionsPayloadEx);
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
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
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      for (const field of ['prompt_cache_options', 'user'] as const) {
        const bad = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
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
      const withoutUsage = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
        body: jsonBody({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(withoutUsage.status).toBe(200);
      expect('model' in (observedPayloads[0] as unknown as Record<string, unknown>)).toBe(false);
      expect(observedPayloads[0]?.stream_options?.include_usage).toBe(true);
      expect(withoutUsage.bodyText).not.toContain('"choices":[]');
      expect(withoutUsage.bodyText).toContain('data: [DONE]');

      // With stream_options.include_usage: true: client receives normalized nested usage chunk.
      const withUsage = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
        body: jsonBody({ model: 'gpt-5', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(withUsage.status).toBe(200);
      expect(withUsage.bodyText).toContain('"choices":[]');
      expect(withUsage.bodyText).toContain('"cached_tokens":8');
      expect(withUsage.bodyText).toContain('"reasoning_tokens":2');
    });

    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    // 2 calls aggregated into same hour bucket: 2 * (12 bare input + 8 cache read + 5 output)
    expect(tokenCountsFromUsage(usageRows[0]!)).toEqual({
      input: 24,
      input_cache_read: 16,
      output: 10,
    });
  });

  it('strips zero-total placeholder usage chunks without losing choices, non-zero intermediate usage, or final metering', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'deepseek-cached',
        endpoints: { openaiChatCompletions: {} },
        options: stubUpstreamOptions({ usageCachedTokensAccounting: 'auto' }),
      }),
    ]);

    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: 'chatcmpl_placeholder',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'deepseek-cached',
              choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
              usage: { prompt_tokens: 0, completion_tokens: 2, total_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } },
            });
            // Intermediate zero-total placeholder with choices and cached_tokens before the real summary.
            yield ok({
              id: 'chatcmpl_placeholder',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'deepseek-cached',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, prompt_tokens_details: { cached_tokens: 2432 } },
            });
            yield ok({
              id: 'chatcmpl_placeholder',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'deepseek-cached',
              choices: [],
              usage: { prompt_tokens: 4846, completion_tokens: 307, total_tokens: 5153, prompt_tokens_details: { cached_tokens: 2432 } },
            });
            // Trailing usage-only zero-total placeholder must be dropped without clobbering metered usage.
            yield ok({
              id: 'chatcmpl_placeholder',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'deepseek-cached',
              choices: [],
              usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } },
            });
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      const sseRes = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
        body: jsonBody({
          model: 'deepseek-cached',
          stream: true,
          stream_options: { include_usage: true, continuous_usage_stats: true },
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(sseRes.status).toBe(200);
      const frames = sseRes.bodyText
        .split('\n')
        .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
        .map(line => JSON.parse(line.slice(6)) as OpenAIChatCompletionsStreamEventEx);
      expect(frames.some(frame => !isOpenAIChatCompletionsErrorEvent(frame) && frame.choices[0]?.finish_reason === 'stop')).toBe(true);
      const usages = frames
        .filter((frame): frame is Exclude<OpenAIChatCompletionsStreamEventEx, { error: unknown }> => !isOpenAIChatCompletionsErrorEvent(frame) && frame.usage != null)
        .map(frame => frame.usage);
      expect(usages).toEqual([
        { prompt_tokens: 0, completion_tokens: 2, total_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } },
        { prompt_tokens: 4846, completion_tokens: 307, total_tokens: 5153, prompt_tokens_details: { cached_tokens: 2432 } },
      ]);
    });

    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(tokenCountsFromUsage(usageRows[0]!)).toEqual({
      input: 2414,
      input_cache_read: 2432,
      output: 307,
    });
  });

  it('preserves foldsExclusiveCacheTokens fail-loud RangeError when usageCachedTokensAccounting=exclusive contradicts total_tokens', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'gpt-exclusive',
        endpoints: { openaiChatCompletions: {} },
        options: stubUpstreamOptions({ usageCachedTokensAccounting: 'exclusive' }),
      }),
    ]);

    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: 'chatcmpl_bad',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'gpt-exclusive',
              choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
            });
            // Inclusive total (100 + 20 = 120) contradicts usageCachedTokensAccounting=exclusive -> MUST throw RangeError!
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
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      // Non-streaming: stream panic propagates out of collectStream as stage panic (RangeError).
      await expect(runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
        body: jsonBody({ model: 'gpt-exclusive', messages: [{ role: 'user', content: 'hi' }] }),
      })).rejects.toThrow(RangeError);

      // Streaming: mid-stream RangeError caught by encode-protocol-response, logged, and rendered as SSE error frame.
      const logs: LogEntry[] = [];
      const sseRes = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
        body: jsonBody({ model: 'gpt-exclusive', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      }, { logs });
      expect(sseRes.status).toBe(200);
      expect(sseRes.bodyText).toContain('usageCachedTokensAccounting is set to exclusive');
      expect(logs.some(entry => entry.level === 'error')).toBe(true);

      const panicResp = getCompiledHttpRoute('openaiChatCompletions').renderHostError({ kind: 'panic', error: new RangeError('exclusive mismatch') })['inbound.http.response'];
      expect(panicResp.head.status).toBe(500);
      const transportPanicResp = getCompiledHttpRoute('openaiChatCompletions').renderHostError({ kind: 'panic', error: new HttpTransportError(new Error('reset')) })['inbound.http.response'];
      expect(transportPanicResp.head.status).toBe(502);
    });
  });

  it('applies atomic OpenAI Chat Completions protocol options, role compatibility, prompt_cache_key strip, and affinity round-trip', async () => {
    const baseOptions = stubUpstreamOptions();

    // stream_options shaping: include-usage (default), continuous (vLLM/SGLang), omit (Mistral / strict proxies)
    const defaultShaped = shapeOpenAIChatCompletionsRequestPayload(
      { messages: [{ role: 'user', content: 'hi' }] },
      baseOptions,
    );
    expect(defaultShaped.stream_options).toEqual({ include_usage: true });
    const continuousShaped = shapeOpenAIChatCompletionsRequestPayload(
      { messages: [{ role: 'user', content: 'hi' }] },
      stubUpstreamOptions({ openaiChatCompletionsStreamUsage: 'continuous' }),
    );
    expect(continuousShaped.stream_options).toEqual({ include_usage: true, continuous_usage_stats: true });
    const omittedShaped = shapeOpenAIChatCompletionsRequestPayload(
      { messages: [{ role: 'user', content: 'hi' }], stream_options: { include_usage: true, continuous_usage_stats: true } },
      stubUpstreamOptions({ openaiChatCompletionsStreamUsage: 'omit' }),
    );
    expect(omittedShaped.stream_options).toBeUndefined();
    const omittedWithoutInput = shapeOpenAIChatCompletionsRequestPayload(
      { messages: [{ role: 'user', content: 'hi' }] },
      stubUpstreamOptions({ openaiChatCompletionsStreamUsage: 'omit' }),
    );
    expect(omittedWithoutInput.stream_options).toBeUndefined();

    // Disable thinking wire styles: effort-none (preserve), qwen-enable-thinking-false, deepseek-thinking-disabled
    const effortPreserved = applyOpenAIChatDisableThinkingStyle(
      { messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none' },
      baseOptions,
    ) as unknown as Record<string, unknown>;
    expect(effortPreserved.reasoning_effort).toBe('none');
    expect(effortPreserved.enable_thinking).toBeUndefined();
    expect(effortPreserved.thinking).toBeUndefined();

    const qwenOut = applyOpenAIChatDisableThinkingStyle(
      { messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none' },
      stubUpstreamOptions({ openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false' }),
    ) as unknown as Record<string, unknown>;
    expect(qwenOut.reasoning_effort).toBeUndefined();
    expect(qwenOut.enable_thinking).toBe(false);

    // Mistral strict field allowlist
    const mistralOut = applyOpenAIChatStrictFieldWhitelist(
      {
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 512,
        watermarking: true,
        metadata: { user_id: 'secret' },
        stream_options: { include_usage: true, continuous_usage_stats: true },
      } as OpenAIChatCompletionsPayloadEx,
      stubUpstreamOptions({ openaiChatCompletionsStrictFieldWhitelist: 'mistral' }),
    ) as unknown as Record<string, unknown>;
    expect(mistralOut.max_tokens).toBe(512);
    expect(mistralOut.watermarking).toBe(true);
    expect(mistralOut.metadata).toBeUndefined();
    expect(mistralOut.stream_options).toBeUndefined();

    // Composed pipeline check: json_schema fallback before role compatibility, disable thinking, max_tokens, prompt_cache_key strip, and affinity round-trip
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_ds_a', sortOrder: 0 }), [
      makeTestUpstreamModel({
        id: 'deepseek-r1',
        endpoints: { openaiChatCompletions: {} },
        options: stubUpstreamOptions({
          openaiChatCompletionsMaxTokensParam: 'max_tokens',
          openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled',
          openaiChatCompletionsJsonSchemaFallback: 'downgrade-json-object',
          stripPromptCacheKey: true,
          instructionRole: 'system',
          inlineSystem: 'rewrite-all',
        }),
      }),
    ]);
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_ds_b', sortOrder: 1 }), [
      makeTestUpstreamModel({ id: 'deepseek-r1', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const observed: Array<{ upstreamId: string; payload: OpenAIChatCompletionsPayloadEx }> = [];
    const turn1 = await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (req, scope) => {
          observed.push({ upstreamId: req.upstream.id, payload: req.payload as OpenAIChatCompletionsPayloadEx });
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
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
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
      body: jsonBody({
        model: 'deepseek-r1',
        max_tokens: null,
        max_completion_tokens: 256,
        prompt_cache_key: 'should-strip',
        reasoning_effort: 'none',
        response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } },
        messages: [
          { role: 'developer', content: 'lead' },
          { role: 'user', content: 'hi' },
          { role: 'system', content: 'mid' },
        ],
      }),
    }));
    expect(turn1.status).toBe(200);
    expect((observed[0]?.payload as unknown as Record<string, unknown>).prompt_cache_key).toBeUndefined();
    expect((observed[0]?.payload as unknown as Record<string, unknown>).reasoning_effort).toBeUndefined();
    expect((observed[0]?.payload as unknown as Record<string, unknown>).thinking).toEqual({ type: 'disabled' });
    expect((observed[0]?.payload as unknown as Record<string, unknown>).max_tokens).toBe(256);
    expect((observed[0]?.payload as unknown as Record<string, unknown>).max_completion_tokens).toBeUndefined();
    expect(observed[0]?.payload.response_format).toEqual({ type: 'json_object' });
    expect(String(observed[0]?.payload.messages[0]?.content)).toContain('"ok"');
    expect(observed[0]?.payload.messages.map(m => m.role)).toEqual(['system', 'system', 'user', 'user']);

    const turn1Body = JSON.parse(turn1.bodyText) as {
      choices: Array<{ message: { reasoning_content?: string; reasoning_opaque?: string } }>;
    };
    expect(turn1Body.choices[0]?.message.reasoning_content).toBe('chain-of-thought');
    expect(turn1Body.choices[0]?.message.reasoning_opaque).toBeDefined();
    expect(turn1Body.choices[0]?.message.reasoning_opaque).not.toBe('op_1');
  });

  it('translates OpenAI Chat Completions through Anthropic Messages peer body without leaking anthropic-beta', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_anth_target' }), [
      makeTestUpstreamModel({ id: 'claude-via-chat', endpoints: { anthropicMessages: {} } }),
    ]);

    let observedBeta: readonly string[] | undefined;
    const res = await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (req, scope) => {
          observedBeta = req.anthropicBeta;
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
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
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
      headers: [['content-type', 'application/json'], ['anthropic-beta', 'must-not-leak']],
      body: jsonBody({ model: 'claude-via-chat', messages: [{ role: 'user', content: 'hi' }] }),
    }));
    expect(res.status).toBe(200);
    expect(observedBeta).toEqual([]);
    const parsed = JSON.parse(res.bodyText) as { choices: Array<{ message: { content: string } }> };
    expect(parsed.choices[0]?.message.content).toBe('from claude');
    const usage = await env.repo.usage.listAll();
    expect(usage).toHaveLength(1);
    expect(tokenCountsFromUsage(usage[0]!)).toEqual({ input: 9, output: 3 });
  });

  it('stamps a single Floway chatcmpl- response id across SSE chunks and non-streaming JSON while keeping in-band error events untouched', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'gpt-5', endpoints: { openaiChatCompletions: {} } }),
    ]);

    let mode: 'normal' | 'error' = 'normal';
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            if (mode === 'error') {
              yield ok({ error: { message: 'upstream failed' } });
              return;
            }
            // Simulate Azure's leading prompt-filter chunk with empty id/model/created followed by varying upstream ids.
            yield ok({
              id: '',
              object: 'chat.completion.chunk' as const,
              created: 0,
              model: '',
              choices: [],
            });
            yield ok({
              id: 'upstream-id-1',
              object: 'chat.completion.chunk' as const,
              created: 1700000,
              model: 'gpt-5',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }],
            });
            yield ok({
              id: 'upstream-id-2',
              object: 'chat.completion.chunk' as const,
              created: 1700000,
              model: 'gpt-5',
              choices: [{ index: 0, delta: { content: '!' }, finish_reason: 'stop' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const sseRes = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
        body: jsonBody({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(sseRes.status).toBe(200);
      const sseIds = sseRes.bodyText
        .split('\n\n')
        .filter(block => block.startsWith('data: ') && block !== 'data: [DONE]')
        .map(block => (JSON.parse(block.slice('data: '.length)) as { id: string }).id);
      expect(sseIds.length).toBeGreaterThanOrEqual(2);
      expect(sseIds[0]).toMatch(/^chatcmpl-[0-9a-f]{32}$/);
      expect(new Set(sseIds).size).toBe(1);

      const jsonRes = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
        body: jsonBody({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(jsonRes.status).toBe(200);
      const parsed = JSON.parse(jsonRes.bodyText) as { id: string; model: string; created: number; choices: Array<{ message: { content: string } }> };
      expect(parsed.id).toMatch(/^chatcmpl-[0-9a-f]{32}$/);
      expect(parsed.id).not.toBe(sseIds[0]);
      expect(parsed.model).toBe('gpt-5');
      expect(parsed.created).toBe(1700000);
      expect(parsed.choices[0]?.message.content).toBe('hi!');

      mode = 'error';
      const errRes = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), env.services, {
        body: jsonBody({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(errRes.status).toBe(200);
      const errFrame = errRes.bodyText
        .split('\n\n')
        .find(block => block.startsWith('data: '));
      expect(JSON.parse(errFrame!.slice('data: '.length))).toEqual({ error: { message: 'upstream failed' } });
    });
  });

  it('rewrites all system and developer roles to user on native Chat Completions and translated Responses/Gemini targets', async () => {
    const rewriteAllOptions = stubUpstreamOptions({ instructionRole: 'user' });
    const toolResult = { role: 'tool' as const, tool_call_id: 'call_1', content: 'result' };
    const messages: OpenAIChatCompletionsMessageEx[] = [
      { role: 'developer', content: 'base rules' },
      { role: 'user', content: 'hello' },
      { role: 'system', content: [{ type: 'text', text: 'inline rules' }] },
      toolResult,
    ];
    expect(applyOpenAIChatRoleCompatibility({ messages }, stubUpstreamOptions()).messages).toEqual(messages);
    expect(applyOpenAIChatRoleCompatibility({ messages }, rewriteAllOptions).messages).toEqual([
      { role: 'system', content: '' },
      { role: 'user', content: 'base rules' },
      { role: 'user', content: 'hello' },
      { role: 'user', content: [{ type: 'text', text: 'inline rules' }] },
      toolResult,
    ]);

    // User-first conversation does not prepend an empty leading system message.
    expect(applyOpenAIChatRoleCompatibility({
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'system', content: 'inline rules' },
        { role: 'developer', content: 'more rules' },
      ],
    }, rewriteAllOptions).messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'user', content: 'inline rules' },
      { role: 'user', content: 'more rules' },
    ]);

    // Translated OpenAI Responses target rewrites once on the target protocol.
    const responsesEnv = createTestPipelineEnv();
    await seedUpstream(responsesEnv.repo, makeUpstreamRecord({ id: 'up_chat_to_resp_user' }), [
      makeTestUpstreamModel({
        id: 'gpt-resp-user',
        endpoints: { openaiResponses: {} },
        options: rewriteAllOptions,
      }),
    ]);
    let observedResponsesPayload: CanonicalOpenAIResponsesPayload<TextValue> | undefined;
    await withUpstreamHandlers({
      custom: {
        openaiResponses: async (req, scope) => {
          observedResponsesPayload = req.payload;
          const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({ type: 'response.completed', sequence_number: 0, response: { id: 'resp_1', object: 'response', created_at: 0, status: 'completed', model: 'gpt-resp-user', output: [] } as never });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), responsesEnv.services, {
        body: jsonBody({
          model: 'gpt-resp-user',
          messages: [
            { role: 'system', content: 'base instructions' },
            { role: 'user', content: 'hello' },
            { role: 'system', content: 'inline instructions' },
          ],
        }),
      });
      expect(res.status).toBe(200);
    });
    expect(observedResponsesPayload?.instructions).toBe('');
    expect(observedResponsesPayload?.input).toEqual([
      { type: 'message', role: 'user', content: 'base instructions' },
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'message', role: 'user', content: 'inline instructions' },
    ]);

    // Translated Gemini GenerateContent target rewrites once on the target protocol.
    const geminiEnv = createTestPipelineEnv();
    await seedUpstream(geminiEnv.repo, makeUpstreamRecord({ id: 'up_chat_to_gem_user' }), [
      makeTestUpstreamModel({
        id: 'gem-user',
        endpoints: { geminiGenerateContent: {} },
        options: rewriteAllOptions,
      }),
    ]);
    let observedGeminiPayload: GeminiGenerateContentPayload<TextValue> | undefined;
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (req, scope) => {
          observedGeminiPayload = req.payload;
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), geminiEnv.services, {
        body: jsonBody({
          model: 'gem-user',
          messages: [
            { role: 'system', content: 'Be concise.' },
            { role: 'user', content: 'Say hello' },
          ],
        }),
      });
      expect(res.status).toBe(200);
    });
    expect(observedGeminiPayload?.systemInstruction).toEqual({ parts: [{ text: '' }] });
    expect(observedGeminiPayload?.contents).toEqual([
      { role: 'user', parts: [{ text: 'Be concise.' }] },
      { role: 'user', parts: [{ text: 'Say hello' }] },
    ]);
  });

  it('normalizes same-protocol Chat Completions reasoning fields, round-trips thinking_blocks affinity across failover, preserves native error bodies, and suppresses sidecars when off', async () => {
    const normalizeEnv = createTestPipelineEnv({
      auth: {
        clientSettings: resolveClientSettings({
          key: {
            openaiChatCompletionsReasoningTextField: 'reasoning_text',
            openaiChatCompletionsRoundTripSidecar: 'thinking_blocks',
            openaiChatCompletionsNormalizeSameProtocolReasoning: true,
          },
        }),
      },
    });
    await seedUpstream(normalizeEnv.repo, makeUpstreamRecord({ id: 'up_other', sortOrder: 0 }), [
      makeTestUpstreamModel({
        id: 'deepseek-r1',
        endpoints: { openaiChatCompletions: {} },
      }),
    ]);
    await seedUpstream(normalizeEnv.repo, makeUpstreamRecord({ id: 'up_owner', sortOrder: 1 }), [
      makeTestUpstreamModel({
        id: 'deepseek-r1',
        endpoints: { openaiChatCompletions: {} },
      }),
    ]);

    const seenCalls: Array<{ upstreamId: string; payload: OpenAIChatCompletionsPayloadEx<TextValue> }> = [];
    let failUpstreamId: string | null = 'up_other';
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (req, scope) => {
          seenCalls.push({ upstreamId: req.upstream.id, payload: req.payload });
          if (req.upstream.id === failUpstreamId) {
            return {
              response: protocolError(503, { error: { message: 'busy', type: 'server_error', param: null, code: null } }),
            };
          }
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: 'chatcmpl_up_norm',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'deepseek-r1',
              choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'step 1 ' }, finish_reason: null }],
            });
            yield ok({
              id: 'chatcmpl_up_norm',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'deepseek-r1',
              choices: [{ index: 0, delta: { reasoning_content: 'step 2', content: 'done' }, finish_reason: 'stop' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      // Turn 1: up_other fails with 503 so up_owner handles the response and owns the thinking_blocks affinity stamp.
      const turn1 = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), normalizeEnv.services, {
        body: jsonBody({ model: 'deepseek-r1', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(turn1.status).toBe(200);
      expect(seenCalls.map(call => call.upstreamId)).toEqual(['up_other', 'up_owner']);
      const turn1Json = JSON.parse(turn1.bodyText) as { choices: Array<{ message: Record<string, unknown> }> };
      const msg1 = turn1Json.choices[0]!.message;
      expect(msg1.content).toBe('done');
      expect(msg1.reasoning_text).toBe('step 1 step 2');
      expect(msg1.reasoning_content).toBeUndefined();
      expect(msg1.reasoning_opaque).toBeUndefined();
      expect(msg1.reasoning_details).toBeUndefined();
      expect(Array.isArray(msg1.thinking_blocks)).toBe(true);

      // Turn 2: both healthy; thinking_blocks affinity dials up_owner first and restores reasoning_content.
      failUpstreamId = null;
      seenCalls.length = 0;
      const turn2 = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), normalizeEnv.services, {
        body: jsonBody({
          model: 'deepseek-r1',
          stream: false,
          messages: [
            { role: 'user', content: 'hi' },
            msg1,
            { role: 'user', content: 'next' },
          ],
        }),
      });
      expect(turn2.status).toBe(200);
      expect(seenCalls.map(call => call.upstreamId)).toEqual(['up_owner']);
      expect(seenCalls[0]?.payload.messages[1]).toMatchObject({
        role: 'assistant',
        content: 'done',
        reasoning_content: 'step 1 step 2',
      });

      // Turn 3: up_owner fails with 503; failover dials up_other with thinking_blocks and reasoning fields stripped.
      failUpstreamId = 'up_owner';
      seenCalls.length = 0;
      const turn3 = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), normalizeEnv.services, {
        body: jsonBody({
          model: 'deepseek-r1',
          stream: false,
          messages: [
            { role: 'user', content: 'hi' },
            msg1,
            { role: 'user', content: 'failover' },
          ],
        }),
      });
      expect(turn3.status).toBe(200);
      expect(seenCalls.map(call => call.upstreamId)).toEqual(['up_owner', 'up_other']);
      const failoverAssistant = seenCalls[1]?.payload.messages[1] as Record<string, unknown>;
      expect(failoverAssistant.thinking_blocks).toBeUndefined();
      expect(failoverAssistant.reasoning_text).toBeUndefined();
      expect(failoverAssistant.reasoning_content).toBeUndefined();
    });

    const offEnv = createTestPipelineEnv({
      auth: {
        clientSettings: resolveClientSettings({
          key: {
            openaiChatCompletionsReasoningTextField: 'reasoning',
            openaiChatCompletionsRoundTripSidecar: 'off',
            openaiChatCompletionsNormalizeSameProtocolReasoning: true,
          },
        }),
      },
    });
    await seedUpstream(offEnv.repo, makeUpstreamRecord({ id: 'up_off_chat' }), [
      makeTestUpstreamModel({
        id: 'deepseek-r1',
        endpoints: { openaiChatCompletions: {} },
      }),
    ]);

    let returnErrorBody = false;
    const nativeErrorBody = { error: { message: 'quota', code: 429, metadata: { provider: 'openrouter' } } };
    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          if (returnErrorBody) {
            return {
              response: protocolError(429, nativeErrorBody as never),
            };
          }
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: 'chatcmpl_up_off',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'deepseek-r1',
              choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'thought', content: 'ok' }, finish_reason: 'stop' }],
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), offEnv.services, {
        body: jsonBody({ model: 'deepseek-r1', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(res.status).toBe(200);
      const json = JSON.parse(res.bodyText) as { choices: Array<{ message: Record<string, unknown> }> };
      const msg = json.choices[0]!.message;
      expect(msg.reasoning).toBe('thought');
      expect(msg.reasoning_opaque).toBeUndefined();
      expect(msg.reasoning_details).toBeUndefined();

      returnErrorBody = true;
      const errRes = await runHttpEntry(getCompiledHttpRoute('openaiChatCompletions'), offEnv.services, {
        body: jsonBody({ model: 'deepseek-r1', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(errRes.status).toBe(429);
      expect(JSON.parse(errRes.bodyText)).toEqual(nativeErrorBody);
    });
  });
});

import { describe, expect, it, vi } from 'vitest';

import { renderGeminiGenerateContentError } from '../../../../src/pipelines/chat/gemini-generate-content/lib/errors.ts';
import { applyGeminiGenerateContentRoleCompatibility } from '../../../../src/pipelines/chat/gemini-generate-content/lib/shape.ts';
import {
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  serializeBufferedHttpResponseBody,
  type CompiledGatewayHttpRoute,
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
import { saveUpstreamForTest, tokenCountsFromUsage } from '@floway-dev/gateway-repo/testing';
import { HttpTransportError } from '@floway-dev/http';
import { createLazyText, isLazyText, type TextValue } from '@floway-dev/json-shared';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineTerminal,
  err,
  ok,
  required,
  type HttpHeaders,
  type LogEntry,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { serializeSseFrame } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  createDecodeProtocolResponseStage,
  operationOk,
  OPERATION_RESPONSE,
  protocolOpSpaces,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type HttpTransportFailure,
  type OperationStreamError,
  type OutboundHttpFramedResponse,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const textDecoder = new TextDecoder();
const jsonBody = (value: unknown): InboundHttpRequestBody => ({ kind: 'json', value });

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_gem_1',
  kind: 'custom',
  name: 'Gemini Test Upstream',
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

const runHttpEntry = async (
  compiled: CompiledGatewayHttpRoute,
  services: GatewayServices,
  request: {
    readonly url: string;
    readonly method?: string;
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
    'inbound.http.url': request.url,
    'inbound.http.method': request.method ?? 'POST',
    'inbound.http.headers': request.headers ?? [['content-type', 'application/json']],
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
  return {
    status: head.status,
    headers: head.headers,
    bodyText,
  };
};

describe('chat/gemini-generate-content pipeline', () => {
  it('routes :generateContent, :streamGenerateContent, :countTokens, strips models/ prefix, and returns 404/400/500 RPC envelopes', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);

    let observedGeneratePayload: GeminiGenerateContentPayload<TextValue> | undefined;
    let observedCountPayload: GeminiGenerateContentPayload<TextValue> | undefined;
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (req, scope) => {
          observedGeneratePayload = req.payload;
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello ' }] } }],
            });
            yield ok({
              candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Gemini' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 4, thoughtsTokenCount: 3, cachedContentTokenCount: 5, totalTokenCount: 22 },
            });
          })());
          return {
            response: operationOk({ status: 200, headers: [['x-goog-request-id', 'r_gem_1']] }, stream),
          };
        },
        geminiGenerateContentCountTokens: async req => {
          observedCountPayload = req.payload;
          return {
            response: operationOk({ status: 200, headers: [] }, { totalTokens: 19 }),
          };
        },
      },
    }, async () => {
      // Unknown action -> 404 Google RPC
      const unknownRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:bogusAction',
        body: jsonBody({ contents: [] }),
      });
      expect(unknownRes.status).toBe(404);
      expect(JSON.parse(unknownRes.bodyText)).toMatchObject({ error: { code: 404, status: 'NOT_FOUND' } });

      // Malformed JSON -> 400 Google RPC
      const badJsonRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
        body: { kind: 'invalid-json' },
      });
      expect(badJsonRes.status).toBe(400);
      expect(JSON.parse(badJsonRes.bodyText)).toMatchObject({ error: { code: 400, status: 'INVALID_ARGUMENT' } });

      // Pre-header panic response -> HTTP 500 Google RPC (AIP-193 INTERNAL) for both local and transport errors
      const panicResp = getCompiledDataPlane().httpRoutes.geminiGenerateContent.renderHostError({ kind: 'panic', error: new Error('gemini pre-header panic') })['inbound.http.response'];
      expect(panicResp.head.status).toBe(500);
      expect(panicResp.body).toMatchObject({
        kind: 'json',
        value: {
          error: { code: 500, status: 'INTERNAL', message: 'gemini pre-header panic' },
        },
      });
      const transportPanicResp = getCompiledDataPlane().httpRoutes.geminiGenerateContent.renderHostError({ kind: 'panic', error: new HttpTransportError(new Error('dial reset')) })['inbound.http.response'];
      expect(transportPanicResp.head.status).toBe(500);

      // models/ prefix tolerated on :generateContent + stray model stripped + usage metering (candidates + thoughts, cached split)
      const genRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/models/gemini-2.5-pro:generateContent',
        body: jsonBody({ model: 'stray-model', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });
      expect(genRes.status).toBe(200);
      expect('model' in (observedGeneratePayload ?? {})).toBe(false);
      const genBody = JSON.parse(genRes.bodyText) as { candidates: Array<{ content: { parts: Array<{ text?: string; thoughtSignature?: string }> } }> };
      const parts = genBody.candidates[0]?.content.parts ?? [];
      expect(parts.map(p => p.text ?? '').join('')).toBe('Hello Gemini');
      expect(parts.some(p => typeof p.thoughtSignature === 'string' && p.thoughtSignature.length > 0)).toBe(true);
      const usage = await env.repo.usage.listAll();
      expect(usage).toHaveLength(1);
      expect(tokenCountsFromUsage(usage[0]!)).toEqual({
        input: 10,
        input_cache_read: 5,
        output: 7,
      });

      // :streamGenerateContent?alt=sse emits data: frames with no [DONE]
      const sseRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.bodyText).toContain('data: ');
      expect(sseRes.bodyText).toContain('"finishReason":"STOP"');
      expect(sseRes.bodyText).not.toContain('[DONE]');

      // :countTokens via action router (strips nested model, non-billable: aggregated requests stays at 2 from generate + stream)
      const countRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:countTokens',
        body: jsonBody({ generateContentRequest: { model: 'models/gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'count me' }] }] } }),
      });
      expect(countRes.status).toBe(200);
      expect('model' in (observedCountPayload ?? {})).toBe(false);
      expect(JSON.parse(countRes.bodyText)).toEqual({ totalTokens: 19 });
      const usageAfterCount = await env.repo.usage.listAll();
      expect(usageAfterCount).toHaveLength(1);
      expect(usageAfterCount[0]?.requests).toBe(2);
    });
  });

  it('honors Gemini thoughtSignature affinity preference across turns and emits empty-block keepalive', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gem_a', sortOrder: 0 }), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gem_b', sortOrder: 1 }), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);

    const dialed: string[] = [];
    let failA = true;
    let delayStream = false;
    let markStreamPulled!: () => void;
    const streamPulled = new Promise<void>(resolve => { markStreamPulled = resolve; });
    let releaseStream!: () => void;
    const streamGate = new Promise<void>(resolve => { releaseStream = resolve; });

    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (req, scope) => {
          dialed.push(req.upstream.id);
          if (failA && req.upstream.id === 'up_gem_a') {
            return {
              response: err({
                kind: 'raw',
                head: { status: 503, headers: [['content-type', 'text/plain']] },
                body: { kind: 'text', text: 'overloaded' },
              }),
            };
          }
          const shouldDelay = delayStream;
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            if (shouldDelay) {
              markStreamPulled();
              await streamGate;
            }
            yield ok({
              candidates: [{
                index: 0,
                content: {
                  role: 'model',
                  parts: [
                    { text: 'thinking', thought: true, thoughtSignature: `sig_${req.upstream.id}` },
                    { text: `reply from ${req.upstream.id}` },
                  ],
                },
                finishReason: 'STOP',
              }],
            });
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      const turn1 = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
        body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }] }),
      });
      expect(turn1.status).toBe(200);
      expect(dialed).toEqual(['up_gem_a', 'up_gem_b']);
      const turn1Body = JSON.parse(turn1.bodyText) as { candidates: Array<{ content: unknown }> };

      // Turn 2 replays model content with wrapped thoughtSignature -> prefers up_gem_b!
      failA = false;
      delayStream = true;
      dialed.length = 0;
      vi.useFakeTimers();
      try {
        const turn2Promise = runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
          url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
          body: jsonBody({
            contents: [
              { role: 'user', parts: [{ text: 'turn 1' }] },
              turn1Body.candidates[0]!.content,
              { role: 'user', parts: [{ text: 'turn 2' }] },
            ],
          }),
        });
        await streamPulled;
        await vi.advanceTimersByTimeAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
        releaseStream();
        const turn2 = await turn2Promise;
        expect(turn2.status).toBe(200);
        expect(dialed).toEqual(['up_gem_b']);
        expect(turn2.bodyText.startsWith('\n\n')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('normalizes Google RPC array-wrapped errors, catches mid-stream panics, and checks stream completeness', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);

    const rpcErrorPipeline = compile(compose({
      name: 'test:upstream:gemini-rpc-array-error',
      spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: OPERATION_RESPONSE,
      stages: [
        createDecodeProtocolResponseStage('geminiGenerateContent'),
        defineTerminal({
          name: 'test:upstream:gemini-rpc-array-error:wire',
          response: {
            'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
          },
          execute: async () => ({
            'outbound.http.framed': ok({
              kind: 'error-body' as const,
              head: {
                status: 400,
                headers: [['content-type', 'application/json'], ['request-id', 'req_rpc_412']] as HttpHeaders,
              },
              body: {
                kind: 'json' as const,
                value: [{ error: { code: 412, status: 'FAILED_PRECONDITION', message: 'not ready' } }],
              },
            }),
          }),
        }),
      ],
    }));

    const errRes = await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (req, scope) => {
          const subCall = scope.run(rpcErrorPipeline, {
            upstream: req.upstream,
            model: req.model,
            payload: req.payload,
            'inbound.http.headers': req['inbound.http.headers'],
          }, scope.services);
          try {
            return await subCall;
          } finally {
            scope.cancel(subCall);
          }
        },
      },
    }, async () => await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
      body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    }));
    expect(errRes.status).toBe(400);
    expect(errRes.headers.some(([name, v]) => name.toLowerCase() === 'request-id' && v === 'req_rpc_412')).toBe(true);
    expect(JSON.parse(errRes.bodyText)).toEqual({
      error: { code: 412, status: 'FAILED_PRECONDITION', message: 'not ready' },
    });

    const bytesErr = renderGeminiGenerateContentError({
      kind: 'raw',
      head: { status: 503, headers: [['content-type', 'application/octet-stream']] },
      body: { kind: 'bytes', bytes: new Uint8Array([0xff, 0x20, 0x62, 0x61, 0x64, 0x20]) },
    });
    expect(bytesErr.head.status).toBe(503);
    expect(bytesErr.body).toEqual({
      kind: 'json',
      value: { error: { code: 503, status: 'UNAVAILABLE', message: '\ufffd bad' } },
    });

    let mode: 'truncated' | 'panic' = 'truncated';
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (_req, scope) => {
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }] });
            if (mode === 'panic') throw new Error('gemini stream panic');
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      const truncRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });
      expect(truncRes.status).toBe(200);
      expect(truncRes.bodyText).toContain('without a terminal event');

      mode = 'panic';
      const logs: LogEntry[] = [];
      const panicRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      }, { logs });
      expect(panicRes.status).toBe(200);
      expect(panicRes.bodyText).toContain('gemini stream panic');
      expect(panicRes.bodyText).toContain('"code":500');
      expect(logs.some(entry => entry.level === 'error')).toBe(true);
    });
  });

  it('rejects unsupported tools and parts at translation, preserves safetySettings, and suppresses thought parts on translated targets', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_chat_for_gem' }), [
      makeTestUpstreamModel({ id: 'gpt-for-gem', endpoints: { openaiChatCompletions: {} } }),
    ]);

    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: 'chatcmpl_gem_1',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'gpt-for-gem',
              choices: [{ index: 0, delta: { reasoning_text: 'secret thought', content: 'visible answer' } as never, finish_reason: null }],
            });
            yield ok({
              id: 'chatcmpl_gem_1',
              object: 'chat.completion.chunk' as const,
              created: 1,
              model: 'gpt-for-gem',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            });
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      // Unsupported tools (like codeExecution) are rejected at translation.
      const unsupportedToolRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-for-gem:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'run python' }] }],
          tools: [{ codeExecution: {} }],
        }),
      });
      expect(unsupportedToolRes.status).toBe(400);
      expect(JSON.parse(unsupportedToolRes.bodyText)).toMatchObject({
        error: { code: 400, status: 'INVALID_ARGUMENT', message: expect.stringContaining('codeExecution') },
      });

      // Unsupported parts (like fileData) are rejected at translation.
      const unsupportedPartRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-for-gem:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'describe' }, { fileData: { fileUri: 'gs://bucket/a.png' } }] }],
        }),
      });
      expect(unsupportedPartRes.status).toBe(400);
      expect(JSON.parse(unsupportedPartRes.bodyText)).toMatchObject({
        error: { code: 400, status: 'INVALID_ARGUMENT' },
      });

      // safetySettings are tolerated and thought parts are suppressed unless includeThoughts is true.
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-for-gem:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          safetySettings: [{ category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }],
        }),
      });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.bodyText) as { candidates: Array<{ content: { parts: Array<{ text?: string; thought?: boolean }> } }> };
      expect(body.candidates[0]?.content.parts.some(p => p.thought === true)).toBe(false);
      expect(body.candidates[0]?.content.parts[0]?.text).toBe('visible answer');
    });
  });

  it('translates Gemini countTokens through Anthropic Messages without billing and preserves top-level fields', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_anth_for_gem' }), [
      makeTestUpstreamModel({ id: 'claude-for-gem', endpoints: { anthropicMessages: {} } }),
    ]);

    let observedAnthropicBeta: readonly string[] | undefined;
    let observedAnthropicPayload: AnthropicMessagesPayload<TextValue> | undefined;
    await withUpstreamHandlers({
      custom: {
        anthropicMessagesCountTokens: async req => {
          observedAnthropicBeta = req.anthropicBeta;
          observedAnthropicPayload = req.payload;
          return {
            response: operationOk({ status: 200, headers: [] }, { total_tokens: 33 }),
          };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/claude-for-gem:countTokens',
        body: jsonBody({
          model: 'models/claude-for-gem',
          systemInstruction: { parts: [{ text: 'You are terse.' }] },
          generationConfig: {
            maxOutputTokens: 256,
            temperature: 0.5,
            topP: 0.9,
            topK: 40,
            stopSequences: ['END'],
          },
          contents: [{ role: 'user', parts: [{ text: 'count via anthropic' }] }],
        }),
      });
      expect(res.status).toBe(200);
      expect(observedAnthropicBeta).toEqual([]);
      expect(observedAnthropicPayload?.system).toMatchObject([{ type: 'text', text: 'You are terse.' }]);
      for (const forbidden of ['max_tokens', 'stream', 'temperature', 'top_p', 'top_k', 'stop_sequences'] as const) {
        expect(forbidden in (observedAnthropicPayload ?? {})).toBe(false);
      }
      expect(JSON.parse(res.bodyText)).toEqual({ totalTokens: 33 });

      const badToolRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/claude-for-gem:countTokens',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'count with codeExecution' }] }],
          tools: [{ codeExecution: {} }],
        }),
      });
      expect(badToolRes.status).toBe(400);
    });
    expect(await env.repo.usage.listAll()).toHaveLength(0);
  });

  it('applies empty-tools-tool-choice-none in Gemini target shaping', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gem_shape' }), [
      makeTestUpstreamModel({
        id: 'gemini-2.5-pro-shaped',
        endpoints: { geminiGenerateContent: {} },
        options: stubUpstreamOptions({
          emptyToolsToolChoiceNone: true,
        }),
      }),
    ]);

    const observedPayloads: GeminiGenerateContentPayload<TextValue>[] = [];
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (req, scope) => {
          observedPayloads.push(req.payload);
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              candidates: [{
                index: 0,
                content: { role: 'model', parts: [{ text: 'ok' }] },
                finishReason: 'STOP',
              }],
            });
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      // Native Gemini empty tools rewrites functionCallingConfig to NONE while preserving sibling toolConfig and generationConfig fields.
      const emptyToolsRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro-shaped:generateContent',
        body: jsonBody({
          contents: [{ role: 'user', parts: [{ text: 'no tools' }] }],
          tools: [],
          toolConfig: {
            includeServerSideToolInvocations: true,
            functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['stale'] },
          },
          generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } },
        }),
      });
      expect(emptyToolsRes.status).toBe(200);
      expect(observedPayloads[0]?.toolConfig).toEqual({
        includeServerSideToolInvocations: true,
        functionCallingConfig: { mode: 'NONE' },
      });
      expect(observedPayloads[0]?.generationConfig?.thinkingConfig).toEqual({
        thinkingLevel: 'HIGH',
        includeThoughts: true,
      });
    });
  });

  it('coalesces multi-chunk text and trailing thoughtSignature into a single part[0] on non-streaming :generateContent', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gem_coalesce' }), [
      makeTestUpstreamModel({ id: 'gpt-4o-coalesce', endpoints: { openaiChatCompletions: {} } }),
    ]);

    await withUpstreamHandlers({
      custom: {
        openaiChatCompletions: async (_req, scope) => {
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({ id: 'chatcmpl_c', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-coalesce', choices: [{ index: 0, delta: { role: 'assistant', content: 'The exact title ' }, finish_reason: null }] });
            yield ok({ id: 'chatcmpl_c', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-coalesce', choices: [{ index: 0, delta: { content: 'is Example ' }, finish_reason: null }] });
            yield ok({ id: 'chatcmpl_c', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-coalesce', choices: [{ index: 0, delta: { content: 'Domain.' }, finish_reason: 'stop' }] });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gpt-4o-coalesce:generateContent',
        body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.bodyText) as {
        candidates: Array<{ content: { parts: Array<{ text?: string; thoughtSignature?: string }> } }>;
      };
      const parts = body.candidates[0]?.content.parts ?? [];
      expect(parts).toHaveLength(1);
      expect(parts[0]?.text).toBe('The exact title is Example Domain.');
      expect(typeof parts[0]?.thoughtSignature).toBe('string');
      expect(parts[0]!.thoughtSignature!.length).toBeGreaterThan(0);
    });
  });

  it('stamps a single Floway base64url responseId across streaming frames and non-streaming JSON while leaving error frames untouched', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_gem_resp_id' }), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);

    let mode: 'normal' | 'error' = 'normal';
    await withUpstreamHandlers({
      custom: {
        geminiGenerateContent: async (_req, scope) => {
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            if (mode === 'error') {
              yield ok({ error: { code: 500, message: 'upstream gemini err', status: 'INTERNAL' } });
              return;
            }
            yield ok({
              responseId: 'upstream-gem-1',
              candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello ' }] } }],
            });
            yield ok({
              responseId: 'upstream-gem-2',
              candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'world' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const sseRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });
      expect(sseRes.status).toBe(200);
      const sseIds = sseRes.bodyText
        .split('\n\n')
        .filter(block => block.startsWith('data: '))
        .map(block => (JSON.parse(block.slice('data: '.length)) as { responseId: string }).responseId);
      expect(sseIds).toHaveLength(2);
      expect(sseIds[0]).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(sseIds[0]).not.toBe('upstream-gem-1');
      expect(new Set(sseIds).size).toBe(1);

      const jsonRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
        body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });
      expect(jsonRes.status).toBe(200);
      const parsedJson = JSON.parse(jsonRes.bodyText) as { responseId: string };
      expect(parsedJson.responseId).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(parsedJson.responseId).not.toBe('upstream-gem-2');
      expect(parsedJson.responseId).not.toBe(sseIds[0]);

      mode = 'error';
      const errRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
        url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        body: jsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });
      expect(errRes.status).toBe(200);
      expect(JSON.parse(errRes.bodyText)).toEqual({
        error: { code: 500, message: 'upstream gemini err', status: 'INTERNAL' },
      });
    });
  });

  it('rewrites Gemini system instructions and inline system/developer roles to user across generate and countTokens when instructionRole is user', async () => {
    const rewriteAllOptions = stubUpstreamOptions({ instructionRole: 'user' });

    // Already-empty text-only systemInstruction on a user-first request stays untouched.
    const alreadyEmptyPayload: GeminiGenerateContentPayload = {
      systemInstruction: { parts: [{ text: '' }] },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    };
    expect(applyGeminiGenerateContentRoleCompatibility(alreadyEmptyPayload, rewriteAllOptions)).toBe(alreadyEmptyPayload);

    // LazyText systemInstruction moves into contents[0] without unspilling.
    const lazySystem = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'gem-sys-1',
        encoding: 'utf8',
        rawByteLength: 10,
        textByteLength: 10,
        jsonEscapedByteLength: 10,
      },
    }]);
    const lazyResult = applyGeminiGenerateContentRoleCompatibility<TextValue>({
      systemInstruction: { parts: [{ text: lazySystem }] },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    }, rewriteAllOptions);
    expect(lazyResult.systemInstruction).toEqual({ parts: [{ text: '' }] });
    expect(lazyResult.contents[0]?.role).toBe('user');
    expect(isLazyText(lazyResult.contents[0]?.parts?.[0]?.text)).toBe(true);

    // Native countTokens across top-level, user-first (omitted role), and inline-first scenarios.
    for (const scenario of ['top-level', 'user-first', 'inline-first'] as const) {
      const env = createTestPipelineEnv();
      await seedUpstream(env.repo, makeUpstreamRecord({ id: `up_gem_role_${scenario}` }), [
        makeTestUpstreamModel({
          id: 'gemini-user-role',
          endpoints: { geminiGenerateContent: {} },
          options: rewriteAllOptions,
        }),
      ]);
      const hasSystemInstruction = scenario === 'top-level';
      const systemInstruction = { parts: [{ text: 'base rules' }] };
      const user = hasSystemInstruction ? { role: 'user', parts: [{ text: 'hello' }] } : { parts: [{ text: 'hello' }] };
      const inline = { role: 'system', parts: [{ text: 'inline rules' }] };
      const developer = { role: 'developer', parts: [{ text: 'more rules' }, { inlineData: { mimeType: 'image/png', data: 'AA==' } }] };
      const toolResult = { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { ok: true } } }] };

      let observedCountPayload: GeminiGenerateContentPayload<TextValue> | undefined;
      await withUpstreamHandlers({
        custom: {
          geminiGenerateContentCountTokens: async req => {
            observedCountPayload = req.payload;
            return { response: operationOk({ status: 200, headers: [] }, { totalTokens: 1 }) };
          },
        },
      }, async () => {
        const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.geminiGenerateContent, env.services, {
          url: 'http://localhost/v1beta/models/gemini-user-role:countTokens',
          body: jsonBody({
            generateContentRequest: {
              model: 'models/gemini-user-role',
              ...(hasSystemInstruction ? { systemInstruction } : {}),
              contents: scenario === 'inline-first' ? [inline, user, developer, toolResult] : [user, inline, developer, toolResult],
            },
          }),
        });
        expect(res.status).toBe(200);
      });

      const rewrittenInline = { ...inline, role: 'user' };
      expect(observedCountPayload).toEqual({
        ...(scenario !== 'user-first' ? { systemInstruction: { parts: [{ text: '' }] } } : {}),
        contents: [
          ...(hasSystemInstruction ? [{ ...systemInstruction, role: 'user' }] : []),
          ...(scenario === 'inline-first' ? [rewrittenInline, user] : [user, rewrittenInline]),
          { ...developer, role: 'user' },
          toolResult,
        ],
      });
    }
  });

  it('discards inbound.http.raw without pulling a byte when route-action short-circuits on an unknown action', async () => {
    const env = createTestPipelineEnv();
    let pulled = false;
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const raw = createStream(host, () => (async function* () {
      pulled = true;
      yield ok(new TextEncoder().encode('{"contents":[]}'));
    })());

    const call = host.run(getCompiledDataPlane().httpRoutes.geminiGenerateContent.entry, {
      'inbound.http.url': 'http://localhost/v1beta/models/gemini-2.5-pro:unknownAction',
      'inbound.http.method': 'POST',
      'inbound.http.headers': [['content-type', 'application/json']],
      'inbound.http.raw': raw,
    }, env.services);
    const res = await call;
    host.cancel(call);
    host.close();

    expect(res['inbound.http.response'].head.status).toBe(404);
    expect(pulled).toBe(false);
  });
});

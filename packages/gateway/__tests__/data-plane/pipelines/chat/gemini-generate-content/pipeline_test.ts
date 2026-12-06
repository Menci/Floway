import { describe, expect, it } from 'vitest';

import {
  CHAT_BODY_ENTRY,
  CHAT_BODY_EXIT,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../../../../../src/data-plane/pipelines/chat/common/index.ts';
import {
  createGeminiGenerateContentBody,
  createGeminiGenerateContentEntries,
} from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/index.ts';
import {
  stripSafetySettingsFromPayload,
  stripUnsupportedPartFieldsFromPayload,
  stripUnsupportedToolsFromPayload,
} from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/shape.ts';
import { createOpenAIChatCompletionsBody } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/index.ts';
import {
  defineGatewayOpFacts,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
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
  createLogger,
  isStream,
  ok,
  withStageLogger,
  type CompiledPipeline,
  type HttpHeaders,
  type LogEntry,
} from '@floway-dev/pipeline';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  defineUpstreamOpFacts,
  encodeJsonBody,
  OPTIONAL_FLAG_IDS,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  type FlagDefaults,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamPipelineMap,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamServices,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_gem_1',
  kind: 'custom',
  name: 'Gemini Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  flagOverrides: {},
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

const stubUnreachablePeerBody = <Op extends 'anthropicMessages' | 'openaiChatCompletions' | 'openaiResponses'>(
  op: Op,
): ChatBodyPipeline<Op> => {
  const space = defineGatewayOpFacts<Op>();
  return space.compose(`test:stub-peer:${op}`, {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    tail: space.defineStage({
      name: `test:stub-peer:${op}`,
      needs: CHAT_BODY_ENTRY,
      returns: CHAT_BODY_EXIT,
      execute: async () => {
        throw new Error(`Unexpected call to stub peer ${op}`);
      },
    }),
  });
};

const makeStubPeerBodies = (overrides: Partial<ChatPeerBodies> = {}): ChatPeerBodies => ({
  geminiGenerateContent: () => { throw new Error('self peer should not be called'); },
  anthropicMessages: overrides.anthropicMessages ?? (() => stubUnreachablePeerBody('anthropicMessages')),
  openaiChatCompletions: overrides.openaiChatCompletions ?? (() => stubUnreachablePeerBody('openaiChatCompletions')),
  openaiResponses: overrides.openaiResponses ?? (() => stubUnreachablePeerBody('openaiResponses')),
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
    facts: {
      readonly 'http.headers': HttpHeaders;
      readonly upstream: ReturnType<typeof makeTestUpstreamSnapshot>;
      readonly model: ReturnType<typeof makeTestUpstreamModel>;
      readonly payload: unknown;
    },
    scope: {
      readonly services: UpstreamServices;
      readonly createStream: <T, E>(factory: () => AsyncIterable<import('@floway-dev/pipeline').Result<T, E>>) => import('@floway-dev/pipeline').Stream<T, E>;
    },
  ) => Promise<{
    readonly http: import('@floway-dev/upstream').HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<Op>;
    readonly usageModelKey?: string;
  }>,
) => {
  const space = defineUpstreamOpFacts<Op>();
  return space.compose(`test:upstream:${op}`, {
    entry: UPSTREAM_PIPELINE_ENTRY,
    exit: UPSTREAM_PIPELINE_EXIT,
    tail: space.defineStage({
      name: `test:upstream:${op}`,
      needs: UPSTREAM_PIPELINE_ENTRY,
      returns: UPSTREAM_PIPELINE_EXIT,
      execute: async (facts, scope) => await handler(facts as never, scope as never),
    }),
  });
};

const runHttpEntry = async (
  entry: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, import('../../../../../src/data-plane/pipelines/common/index.ts').GatewayServices>,
  services: import('../../../../../src/data-plane/pipelines/common/index.ts').GatewayServices,
  request: {
    readonly url: string;
    readonly method?: string;
    readonly headers?: HttpHeaders;
    readonly body: Uint8Array | null;
  },
  options: { readonly logs?: LogEntry[] } = {},
) => {
  const bg: Promise<unknown>[] = [];
  const rootLog = options.logs !== undefined ? createLogger(entryLog => { options.logs!.push(entryLog); }) : undefined;
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: p => { bg.push(p); },
    ...(rootLog !== undefined ? { log: rootLog } : {}),
  });
  const call = host.run(entry, {
    'http.url': request.url,
    'http.method': request.method ?? 'POST',
    'http.headers': request.headers ?? [['content-type', 'application/json']],
    'http.body': request.body,
  }, {
    services: rootLog !== undefined ? { ...services, log: rootLog } : services,
    deriveServices: withStageLogger,
  });

  const answer = await call;
  let bodyBytes: Uint8Array;
  if (isStream(answer['http.body'])) {
    const chunks: Uint8Array[] = [];
    for await (const item of host.openStream(answer['http.body'])) {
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
    bodyBytes = answer['http.body'] ?? new Uint8Array(0);
  }
  host.cancel(call);
  host.close();
  await Promise.allSettled(bg);
  return {
    status: answer['http.status'],
    headers: answer['http.headers'],
    bodyText: textDecoder.decode(bodyBytes),
  };
};

describe('chat/gemini-generate-content pipeline', () => {
  it('routes :generateContent, :streamGenerateContent, :countTokens, strips models/ prefix, and returns 404/400/500 RPC envelopes', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);

    const plugin = makePlugin('custom', {
      geminiGenerateContent: makeUpstreamStagePipeline('geminiGenerateContent', async (_facts, scope) => {
        const stream = scope.createStream<GeminiGenerateContentStreamEvent, UpstreamStreamError>(() => (async function* () {
          yield ok({
            candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello ' }] } }],
          });
          yield ok({
            candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Gemini' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 4, thoughtsTokenCount: 3, cachedContentTokenCount: 5, totalTokenCount: 22 },
          });
        })());
        return {
          http: { status: 200, statusText: 'OK', headers: [['x-goog-request-id', 'r_gem_1']] },
          outcome: { kind: 'stream', stream },
        };
      }),
      geminiGenerateContentCountTokens: makeUpstreamStagePipeline('geminiGenerateContentCountTokens', async () => ({
        http: { status: 200, statusText: 'OK', headers: [] },
        outcome: { kind: 'result', value: { totalTokens: 19 } },
      })),
    });

    const entries = createGeminiGenerateContentEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    // Unknown action -> 404 Google RPC
    const unknownRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:bogusAction',
      body: encodeJsonBody({ contents: [] }),
    });
    expect(unknownRes.status).toBe(404);
    expect(JSON.parse(unknownRes.bodyText)).toMatchObject({ error: { code: 404, status: 'NOT_FOUND' } });

    // Malformed JSON -> 400 Google RPC
    const badJsonRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
      body: textEncoder.encode('{bad'),
    });
    expect(badJsonRes.status).toBe(400);
    expect(JSON.parse(badJsonRes.bodyText)).toMatchObject({ error: { code: 400, status: 'INVALID_ARGUMENT' } });

    // Pre-header panic response -> HTTP 500 Google RPC
    const panicResp = entries.panicResponse(new Error('gemini pre-header panic'));
    expect(panicResp.status).toBe(500);
    expect(await panicResp.json()).toMatchObject({
      error: { code: 500, status: 'INTERNAL', message: 'gemini pre-header panic' },
    });

    // models/ prefix tolerated on :generateContent + usage metering (candidates + thoughts, cached split)
    const genRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/models/gemini-2.5-pro:generateContent',
      body: encodeJsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(genRes.status).toBe(200);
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
    const sseRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      body: encodeJsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.bodyText).toContain('data: ');
    expect(sseRes.bodyText).toContain('"finishReason":"STOP"');
    expect(sseRes.bodyText).not.toContain('[DONE]');

    // :countTokens via action router (non-billable: aggregated requests stays at 2 from generate + stream)
    const countRes = await runHttpEntry(entries.action, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:countTokens',
      body: encodeJsonBody({ generateContentRequest: { contents: [{ role: 'user', parts: [{ text: 'count me' }] }] } }),
    });
    expect(countRes.status).toBe(200);
    expect(JSON.parse(countRes.bodyText)).toEqual({ totalTokens: 19 });
    const usageAfterCount = await env.repo.usage.listAll();
    expect(usageAfterCount).toHaveLength(1);
    expect(usageAfterCount[0]?.requests).toBe(2);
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
    const plugin = makePlugin('custom', {
      geminiGenerateContent: makeUpstreamStagePipeline('geminiGenerateContent', async (facts, scope) => {
        dialed.push(facts.upstream.id);
        if (failA && facts.upstream.id === 'up_gem_a') {
          return {
            http: { status: 503, statusText: 'Unavailable', headers: [] },
            outcome: {
              kind: 'error',
              error: { source: 'upstream', status: 503, body: textEncoder.encode('overloaded') },
            },
          };
        }
        const stream = scope.createStream<GeminiGenerateContentStreamEvent, UpstreamStreamError>(() => (async function* () {
          await new Promise(resolve => { setTimeout(resolve, 25); });
          yield ok({
            candidates: [{
              index: 0,
              content: {
                role: 'model',
                parts: [
                  { text: 'thinking', thought: true, thoughtSignature: `sig_${facts.upstream.id}` },
                  { text: `reply from ${facts.upstream.id}` },
                ],
              },
              finishReason: 'STOP',
            }],
          });
        })());
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream', stream } };
      }),
    });

    const entries = createGeminiGenerateContentEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
      encodeOptions: { keepAliveIntervalMs: 10 },
    });

    const turn1 = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
      body: encodeJsonBody({ contents: [{ role: 'user', parts: [{ text: 'turn 1' }] }] }),
    });
    expect(turn1.status).toBe(200);
    expect(dialed).toEqual(['up_gem_a', 'up_gem_b']);
    const turn1Body = JSON.parse(turn1.bodyText) as { candidates: Array<{ content: unknown }> };

    // Turn 2 replays model content with wrapped thoughtSignature -> prefers up_gem_b!
    failA = false;
    dialed.length = 0;
    const turn2 = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      body: encodeJsonBody({
        contents: [
          { role: 'user', parts: [{ text: 'turn 1' }] },
          turn1Body.candidates[0]!.content,
          { role: 'user', parts: [{ text: 'turn 2' }] },
        ],
      }),
    });
    expect(turn2.status).toBe(200);
    expect(dialed).toEqual(['up_gem_b']);
    expect(turn2.bodyText.startsWith('\n\n')).toBe(true);
  });

  it('normalizes Google RPC array-wrapped errors, catches mid-stream panics, and checks stream completeness', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } }),
    ]);

    let mode: 'rpc-array-error' | 'truncated' | 'panic' = 'rpc-array-error';
    const plugin = makePlugin('custom', {
      geminiGenerateContent: makeUpstreamStagePipeline('geminiGenerateContent', async (_facts, scope) => {
        if (mode === 'rpc-array-error') {
          return {
            http: { status: 400, statusText: 'Bad Request', headers: [['request-id', 'req_rpc_412']] },
            outcome: {
              kind: 'error',
              error: {
                source: 'upstream',
                status: 400,
                headers: [['content-type', 'application/json'], ['request-id', 'req_rpc_412']],
                body: encodeJsonBody([{ error: { code: 412, status: 'FAILED_PRECONDITION', message: 'not ready' } }]),
              },
            },
          };
        }
        const stream = scope.createStream<GeminiGenerateContentStreamEvent, UpstreamStreamError>(() => (async function* () {
          yield ok({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }] });
          if (mode === 'panic') throw new Error('gemini stream panic');
        })());
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream', stream } };
      }),
    });

    const entries = createGeminiGenerateContentEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const errRes = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
      body: encodeJsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(errRes.status).toBe(412);
    expect(errRes.headers.some(([name, v]) => name.toLowerCase() === 'request-id' && v === 'req_rpc_412')).toBe(true);

    mode = 'truncated';
    const truncRes = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      body: encodeJsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(truncRes.status).toBe(200);
    expect(truncRes.bodyText).toContain('without a terminal event');

    mode = 'panic';
    const logs: LogEntry[] = [];
    const panicRes = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      body: encodeJsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    }, { logs });
    expect(panicRes.status).toBe(200);
    expect(panicRes.bodyText).toContain('gemini stream panic');
    expect(panicRes.bodyText).toContain('"code":500');
    expect(logs.some(entry => entry.level === 'error')).toBe(true);
  });

  it('immutably strips unsupported parts/tools/safetySettings (preserving JSON.rawJSON) and suppresses thought parts on translated targets', async () => {
    const rawNum = (JSON as typeof JSON & { rawJSON: (text: string) => unknown }).rawJSON('1.0');
    const frozenPayload: GeminiGenerateContentPayload = Object.freeze({
      contents: Object.freeze([
        Object.freeze({
          role: 'user' as const,
          parts: Object.freeze([
            Object.freeze({ text: 'keep' }),
            Object.freeze({ fileData: { fileUri: 'gs://bucket/a.png' } }),
            Object.freeze({ functionCall: { name: 'fn', args: { num: rawNum } } }),
          ]),
        }),
      ]) as GeminiGenerateContentPayload['contents'],
      tools: [
        { googleSearch: {} },
        { googleSearch: {}, functionDeclarations: [{ name: 'fn' }] },
      ],
      safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }],
    });

    const cleaned = stripSafetySettingsFromPayload(
      stripUnsupportedToolsFromPayload(stripUnsupportedPartFieldsFromPayload(frozenPayload)),
    );
    expect(cleaned.safetySettings).toBeUndefined();
    expect(cleaned.tools).toEqual([{ functionDeclarations: [{ name: 'fn' }] }]);
    expect(cleaned.contents[0]?.parts).toHaveLength(2);
    // Preserves JSON.rawJSON leaf by identity via immutable copy-on-write.
    expect((cleaned.contents[0]?.parts?.[1] as { functionCall?: { args?: { num?: unknown } } }).functionCall?.args?.num).toBe(rawNum);

    // End-to-end translated Gemini -> OpenAI Chat Completions suppresses thought parts unless includeThoughts is true.
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_chat_for_gem' }), [
      makeTestUpstreamModel({ id: 'gpt-for-gem', endpoints: { openaiChatCompletions: {} } }),
    ]);

    const plugin = makePlugin('custom', {
      openaiChatCompletions: makeUpstreamStagePipeline('openaiChatCompletions', async (_facts, scope) => {
        const stream = scope.createStream<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>(() => (async function* () {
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
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream', stream } };
      }),
    });

    const bodies = {} as {
      gemini: ChatBodyPipeline<'geminiGenerateContent'>;
      chat: ChatBodyPipeline<'openaiChatCompletions'>;
    };
    const peerBodies: ChatPeerBodies = {
      geminiGenerateContent: () => bodies.gemini,
      openaiChatCompletions: () => bodies.chat,
      anthropicMessages: () => stubUnreachablePeerBody('anthropicMessages'),
      openaiResponses: () => stubUnreachablePeerBody('openaiResponses'),
    };
    bodies.gemini = createGeminiGenerateContentBody({ plugins: [plugin], peerBodies });
    bodies.chat = createOpenAIChatCompletionsBody({ plugins: [plugin], peerBodies });
    const entries = createGeminiGenerateContentEntries({ plugins: [plugin], peerBodies, body: bodies.gemini });

    const res = await runHttpEntry(entries.generate, env.services, {
      url: 'http://localhost/v1beta/models/gpt-for-gem:generateContent',
      body: encodeJsonBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.bodyText) as { candidates: Array<{ content: { parts: Array<{ text?: string; thought?: boolean }> } }> };
    expect(body.candidates[0]?.content.parts.some(p => p.thought === true)).toBe(false);
    expect(body.candidates[0]?.content.parts.some(p => p.text === 'visible answer')).toBe(true);
  });

  it('translates Gemini countTokens through Anthropic Messages without billing', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord({ id: 'up_anth_for_gem' }), [
      makeTestUpstreamModel({ id: 'claude-for-gem', endpoints: { anthropicMessages: {} } }),
    ]);

    const plugin = makePlugin('custom', {
      anthropicMessagesCountTokens: makeUpstreamStagePipeline('anthropicMessagesCountTokens', async () => ({
        http: { status: 200, statusText: 'OK', headers: [] },
        outcome: { kind: 'result', value: { total_tokens: 33 } },
      })),
    });

    const entries = createGeminiGenerateContentEntries({
      plugins: [plugin],
      peerBodies: makeStubPeerBodies(),
    });

    const res = await runHttpEntry(entries.countTokens, env.services, {
      url: 'http://localhost/v1beta/models/claude-for-gem:countTokens',
      body: encodeJsonBody({ contents: [{ role: 'user', parts: [{ text: 'count via anthropic' }] }] }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.bodyText)).toEqual({ totalTokens: 33 });
    expect(await env.repo.usage.listAll()).toHaveLength(0);
  });
});

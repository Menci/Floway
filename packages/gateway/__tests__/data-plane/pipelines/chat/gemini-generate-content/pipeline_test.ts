import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../../../src/data-plane/http/serve-pipeline-http.ts';
import type { ModelCandidate } from '../../../../../src/data-plane/models/resolution.ts';
import {
  chatOperationFacts,
  type ChatBodyPipeline,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import type { AffinityCodec } from '../../../../../src/data-plane/pipelines/chat/common/lib/affinity.ts';
import { createGeminiGenerateContentBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/body.ts';
import { createGeminiGenerateContentHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/http.ts';
import { wrapGeminiGenerateContentAffinityStream } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/lib/affinity.ts';
import { createOpenAIChatCompletionsBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../../src/repo/types.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import { createStrictWaitUntil } from '../../strict-wait-until.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  optional,
  required,
  type Deferred,
  type Result,
  type StreamCursor,
} from '@floway-dev/pipeline';
import type { AliasRules, ModelEndpoints, ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  OPTIONAL_FLAG_IDS,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type FlagDefaults,
  type FlagId,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamPipelines,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = 'cd'.repeat(32);

const buildCustomUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up-default',
  kind: 'custom',
  name: 'Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { baseUrl: 'https://custom.test', apiKey: '', endpoints: {}, ingressHeadersRules: [] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const buildApiKey = (userId: number, overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_gemini',
  userId,
  name: 'gemini',
  key: 'sk-gemini',
  serverSecret: SERVER_SECRET,
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
  openaiResponsesRetentionSeconds: 0,
  ...overrides,
});

const ALL_FLAGS_OFF = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

const createStubPlugin = (
  kind: UpstreamKind,
  pipelines: UpstreamPipelines,
): UpstreamPlugin => ({
  kind,
  defaultFlags: ALL_FLAGS_OFF,
  pipelines,
  getModels: async () => [],
});

const createGeminiProviderPipeline = (
  handler: (
    facts: {
      readonly upstream: { readonly id: string };
      readonly model: UpstreamModel;
      readonly payload: GeminiGenerateContentPayload;
      readonly signal: AbortSignal;
    },
    emit: {
      readonly stream: (
        gen: (signal: AbortSignal) => AsyncGenerator<Result<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>, void, unknown>,
        headers?: HttpHeaders,
      ) => { readonly http: HttpResponseFact; readonly outcome: UpstreamOutcome<'geminiGenerateContent'> };
      readonly error: (status: number, body: Record<string, unknown> | string, headers?: HttpHeaders) => {
        readonly http: HttpResponseFact;
        readonly outcome: UpstreamOutcome<'geminiGenerateContent'>;
      };
    },
  ) => Promise<{ readonly http: HttpResponseFact | null; readonly outcome: UpstreamOutcome<'geminiGenerateContent'> }>,
): UpstreamPipeline<'geminiGenerateContent'> =>
  upstreamOperationFacts<'geminiGenerateContent'>().compose('stub:gemini-generate-content', {
    entry: upstreamEntrySlots<'geminiGenerateContent'>(),
    exit: upstreamExitSlots<'geminiGenerateContent'>(),
    stages: [],
    ending: upstreamOperationFacts<'geminiGenerateContent'>().defineStage({
      name: 'stub:gemini-generate-content:dial',
      request: { needs: upstreamEntrySlots<'geminiGenerateContent'>() },
      return: { provides: upstreamExitSlots<'geminiGenerateContent'>() },
      execute: async (facts, scope) => await handler({ ...facts, signal: scope.signal }, {
        stream: (gen, headers = []) => ({
          http: { status: 200, headers, body: null, startedAt: performance.now() },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>(
              producer => gen(producer.signal),
            ),
          },
        }),
        error: (status, body, headers = []) => ({
          http: { status, headers, body: null, startedAt: performance.now() },
          outcome: { kind: 'error', error: { source: 'upstream', status, headers, body } },
        }),
      }),
    }),
  });

const createChatProviderPipeline = (
  handler: (
    payload: OpenAIChatCompletionsPayloadEx,
  ) => AsyncGenerator<Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>, void, unknown>,
): UpstreamPipeline<'openaiChatCompletions'> =>
  upstreamOperationFacts<'openaiChatCompletions'>().compose('stub:chat-for-gemini', {
    entry: upstreamEntrySlots<'openaiChatCompletions'>(),
    exit: upstreamExitSlots<'openaiChatCompletions'>(),
    stages: [],
    ending: upstreamOperationFacts<'openaiChatCompletions'>().defineStage({
      name: 'stub:chat-for-gemini:dial',
      request: { needs: upstreamEntrySlots<'openaiChatCompletions'>() },
      return: { provides: upstreamExitSlots<'openaiChatCompletions'>() },
      execute: async (facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: performance.now() },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(
            () => handler(facts.payload),
          ),
        },
      }),
    }),
  });

const setupGeminiApp = async (options: {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly models: ReadonlyArray<{
    readonly upstreamId: string;
    readonly modelId: string;
    readonly endpoints?: ModelEndpoints;
    readonly enabledFlags?: readonly FlagId[];
  }>;
  readonly alias?: { readonly name: string; readonly targetModelId: string; readonly rules?: AliasRules };
  readonly encode?: { readonly maxCollectionBytes?: number; readonly keepAliveIntervalMs?: number };
  readonly bodyOverride?: ChatBodyPipeline<'geminiGenerateContent'>;
}) => {
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();
  const user: User = (await repo.users.getById(1))!;
  const apiKey = buildApiKey(user.id);
  await repo.apiKeys.save(apiKey);

  const byUpstream = new Map<string, UpstreamModel[]>();
  for (const item of options.models) {
    const list = byUpstream.get(item.upstreamId) ?? [];
    list.push({
      id: item.modelId,
      upstreamModelId: item.modelId,
      limits: { max_output_tokens: 1024 },
      kind: 'chat',
      endpoints: item.endpoints ?? { geminiGenerateContent: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: item.enabledFlags ?? [],
    });
    byUpstream.set(item.upstreamId, list);
  }
  let sortOrder = 0;
  for (const [upstreamId, models] of byUpstream) {
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: upstreamId, name: upstreamId, sortOrder: sortOrder++ }),
      modelsWrite: {
        models: models.map(model => ({ model, source: 'auto' as const })),
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });
  }
  if (options.alias !== undefined) {
    await repo.modelAliases.insert({
      id: 'alias_gem',
      name: options.alias.name,
      kind: 'chat',
      selection: 'first-available',
      displayName: null,
      visibleInModelsList: true,
      targets: [{ target_model_id: options.alias.targetModelId, rules: options.alias.rules ?? {} }],
      announcedMetadata: null,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  }

  const unusedBody = <Op extends ChatTargetApi>(op: Op): ChatBodyPipeline<Op> => {
    const space = chatOperationFacts<Op>();
    return space.compose(`unused:${op}`, {
      entry: {
        'http.headers': required<HttpHeaders>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<Op>>(),
        targetApi: optional<ChatTargetApi>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: space.defineStage({
        name: `unused:${op}:ending`,
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            auth: required<GatewayAuth>(),
            requestedModel: required<string>(),
            candidate: required<ModelCandidate>(),
            payload: required<UpstreamPayload<Op>>(),
            targetApi: optional<ChatTargetApi>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<Op>>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
        execute: async () => { throw new Error(`unexpected ${op} invocation`); },
      }),
    });
  };
  const unusedAnthropic = unusedBody('anthropicMessages');
  const unusedResponses = unusedBody('openaiResponses');

  const bodies: { chat?: ReturnType<typeof createOpenAIChatCompletionsBodyPipeline> } = {};
  const geminiBody = createGeminiGenerateContentBodyPipeline({
    plugins: options.plugins,
    targets: {
      openaiChatCompletions: () => bodies.chat!,
      anthropicMessages: () => unusedAnthropic,
      openaiResponses: () => unusedResponses,
    },
  });
  bodies.chat = createOpenAIChatCompletionsBodyPipeline({
    plugins: options.plugins,
    targets: {
      anthropicMessages: () => unusedAnthropic,
      openaiResponses: () => unusedResponses,
      geminiGenerateContent: () => geminiBody,
    },
  });

  const httpPipeline = createGeminiGenerateContentHttpPipeline({
    body: options.bodyOverride ?? geminiBody,
    ...(options.encode !== undefined ? { encode: options.encode } : {}),
  });
  const entry = asEntry(httpPipeline);

  const bg = createStrictWaitUntil();
  const flush = (): Promise<void> => bg.drainAndExpectNoErrors();
  const takeBackgroundErrors = (): Promise<unknown[]> => bg.takeErrors();

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    await next();
  });
  for (const version of ['v1', 'v1beta']) {
    app.post(`/${version}/models/:modelAction{.+}`, c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.geminiGenerateContent.panicResponse,
      plugins: options.plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));
  }

  return { app, repo, dumpStubs, flush, takeBackgroundErrors };
};

describe('chat/gemini-generate-content pipeline', () => {
  it('streams SSE with empty \\n\\n keepalive (never SSE comments), no [DONE], and applies #799 role rewrite & alias rules natively', async () => {
    const seenPayloads: GeminiGenerateContentPayload[] = [];
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        geminiGenerateContent: createGeminiProviderPipeline(async ({ payload }, emit) => {
          seenPayloads.push(payload);
          return emit.stream(async function* () {
            await new Promise(resolve => setTimeout(resolve, 25));
            yield {
              ok: true,
              value: {
                candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello' }] } }],
              },
            };
            yield {
              ok: true,
              value: {
                candidates: [{ index: 0, content: { role: 'model', parts: [{ text: ' Gemini' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 3, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 16 },
              },
            };
          }, [['x-goog-request-id', 'goog-1']]);
        }),
      }),
    };

    const { app, repo, flush } = await setupGeminiApp({
      plugins,
      models: [{
        upstreamId: 'up-gem',
        modelId: 'gemini-2.5-pro',
        enabledFlags: ['rewrite-all-system-to-user'],
      }],
      alias: {
        name: 'gem-fast',
        targetModelId: 'gemini-2.5-pro',
        rules: { reasoning: { effort: 'none' }, serviceTier: 'fast' },
      },
      encode: { keepAliveIntervalMs: 10 },
    });

    const res = await app.request('/v1beta/models/models/gem-fast:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: 'sys' }] },
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-goog-request-id')).toBe('goog-1');
    const body = await res.text();
    // #800: empty event keepalive (`\n\n`), NEVER `: keepalive`.
    expect(body.startsWith('\n\n')).toBe(true);
    expect(body).not.toContain(': keepalive');
    expect(body).not.toContain('[DONE]');
    expect(body).toContain('"text":"Hello"');
    expect(body).toContain('"finishReason":"STOP"');

    // Native request preserved safetySettings, applied #799 role rewrite, and applied alias rules.
    expect(seenPayloads[0]?.safetySettings).toHaveLength(1);
    expect(seenPayloads[0]?.systemInstruction).toEqual({ parts: [{ text: '' }] });
    expect(seenPayloads[0]?.contents.map(c => c.role)).toEqual(['user', 'user']);
    expect(seenPayloads[0]?.generationConfig?.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(seenPayloads[0]?.serviceTier).toBe('priority');

    await flush();
    const usages = await repo.usage.listAll();
    expect(usages).toHaveLength(1);
    // input=7, cache_read=3, output=4+2=6
    expect(tokenCountsFromUsage(usages[0]!)).toEqual({ input: 7, input_cache_read: 3, output: 6 });
  });

  it('enforces Gemini INTERNAL -> 500, RPC error code mapping, single-element array upstream errors, and unknown action 404', async () => {
    let errorMode: 'internal-418' | 'rpc-412' | 'array-error' = 'internal-418';
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        geminiGenerateContent: createGeminiProviderPipeline(async (_facts, emit) => {
          if (errorMode === 'internal-418') {
            return emit.error(418, 'upstream teapot text');
          }
          if (errorMode === 'rpc-412') {
            return emit.error(
              400,
              { error: { code: 412, status: 'FAILED_PRECONDITION', message: 'not ready' } },
              [['request-id', 'req-412']],
            );
          }
          return emit.error(
            429,
            JSON.stringify([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota exceeded' } }]),
          );
        }),
      }),
    };

    const { app, flush } = await setupGeminiApp({
      plugins,
      models: [{ upstreamId: 'up-gem', modelId: 'gemini-2.5-pro' }],
    });

    // 1. Gateway-generated INTERNAL envelope uses HTTP 500.
    errorMode = 'internal-418';
    const res418 = await app.request('/v1beta/models/gemini-2.5-pro:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(res418.status).toBe(500);
    expect(await res418.json()).toEqual({
      error: { code: 500, message: 'upstream teapot text', status: 'INTERNAL' },
    });

    // 2. Native Google RPC JSON maps HTTP status from body.error.code.
    errorMode = 'rpc-412';
    const res412 = await app.request('/v1beta/models/gemini-2.5-pro:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(res412.status).toBe(412);
    expect(res412.headers.get('request-id')).toBe('req-412');

    // 3. Single-element array upstream error preserved verbatim.
    errorMode = 'array-error';
    const resArr = await app.request('/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(resArr.status).toBe(429);
    expect(await resArr.json()).toEqual([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota exceeded' } }]);

    // 4. Unknown action -> 404.
    const resUnknown = await app.request('/v1beta/models/gemini-2.5-pro:unknownAction', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(resUnknown.status).toBe(404);
    await flush();
  });

  it('strips unsupported fields & suppresses thought parts on translated route, handles truncation, overflow, panic, abort, and affinity', async () => {
    const translatedPayloads: OpenAIChatCompletionsPayloadEx[] = [];
    let geminiMode: 'truncated' | 'overflow' | 'panic' | 'abort-usage' | 'affinity' = 'truncated';
    const seenGeminiCalls: string[] = [];
    const seenGeminiPayloads: GeminiGenerateContentPayload[] = [];

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiChatCompletions: createChatProviderPipeline(async function* (payload) {
          translatedPayloads.push(payload);
          yield {
            ok: true,
            value: {
              id: 'chat-t1',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'chat-only',
              choices: [{
                index: 0,
                delta: { role: 'assistant', reasoning_text: 'hidden thought', content: 'visible answer' } as unknown as OpenAIChatCompletionsStreamEvent['choices'][number]['delta'],
                finish_reason: 'stop',
              }],
            },
          };
        }),
        geminiGenerateContent: createGeminiProviderPipeline(async ({ upstream, payload }, emit) => {
          seenGeminiCalls.push(upstream.id);
          seenGeminiPayloads.push(payload);
          if (geminiMode === 'truncated') {
            return emit.stream(async function* () {
              yield {
                ok: true,
                value: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'cut' }] } }] },
              };
            });
          }
          if (geminiMode === 'overflow') {
            return emit.stream(async function* () {
              yield {
                ok: true,
                value: {
                  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'y'.repeat(1200) }] }, finishReason: 'STOP' }],
                },
              };
            });
          }
          if (geminiMode === 'panic') {
            return emit.stream(async function* () {
              yield {
                ok: true,
                value: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] } }] },
              };
              throw new Error('gemini mid-stream boom');
            });
          }
          if (geminiMode === 'abort-usage') {
            return emit.stream(async function* (signal) {
              yield {
                ok: true,
                value: {
                  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial-1' }] } }],
                  // Also test inconsistent cachedContentTokenCount > promptTokenCount safe degradation.
                  usageMetadata: { promptTokenCount: 4, cachedContentTokenCount: 10, candidatesTokenCount: 5 },
                },
              };
              // Emit a second chunk so Gemini's 1-event affinity lookahead flushes the first chunk immediately.
              yield {
                ok: true,
                value: {
                  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial-2' }] } }],
                },
              };
              await new Promise<void>(resolve => {
                if (signal.aborted) { resolve(); return; }
                signal.addEventListener('abort', () => resolve(), { once: true });
              });
              yield { ok: false, error: { kind: 'protocol', cause: new Error('aborted') } };
            });
          }
          return emit.stream(async function* () {
            yield {
              ok: true,
              value: {
                candidates: [{
                  index: 0,
                  content: { role: 'model', parts: [{ text: 'answer', thoughtSignature: `sig-${upstream.id}` }] },
                  finishReason: 'STOP',
                }],
              },
            };
          });
        }),
      }),
    };

    const { app, repo, flush, takeBackgroundErrors } = await setupGeminiApp({
      plugins,
      models: [
        { upstreamId: 'up-chat', modelId: 'chat-only', endpoints: { openaiChatCompletions: {} } },
        { upstreamId: 'up-g1', modelId: 'gem-1' },
        { upstreamId: 'up-g2', modelId: 'gem-1' },
      ],
      encode: { maxCollectionBytes: 1024 },
    });

    // 1. Translated route strips safetySettings / fileData / googleSearch & suppresses thoughts unless includeThoughts: true.
    const transRes = await app.request('/v1beta/models/chat-only:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [{ text: 'hello' }, { fileData: { fileUri: 'gs://bucket/a.txt' } }],
        }],
        safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }],
        tools: [{ googleSearch: {} }],
      }),
    });
    expect(transRes.status).toBe(200);
    const transJson = await transRes.json() as { candidates: Array<{ content: { parts: Array<{ text?: string; thought?: boolean }> } }> };
    const parts = transJson.candidates[0]!.content.parts;
    expect(parts.some(p => p.thought === true)).toBe(false);
    expect(parts.some(p => p.text === 'visible answer')).toBe(true);
    expect(translatedPayloads[0]?.tools).toBeUndefined();

    // 2. Truncated stream -> terminal Err before metering -> 502 + perf error, zero billing for gem-1.
    geminiMode = 'truncated';
    const truncRes = await app.request('/v1beta/models/gem-1:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(truncRes.status).toBe(502);
    await flush();
    expect((await repo.usage.listAll()).filter(u => u.model === 'gem-1')).toHaveLength(0);
    expect((await repo.performance.listAll()).find(p => p.model === 'gem-1')).toMatchObject({ errorsNoOutput: 1 });

    // 3. Non-streaming byte-bound overflow -> ordinary 502 (no RangeError).
    geminiMode = 'overflow';
    const overRes = await app.request('/v1beta/models/gem-1:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'big' }] }] }),
    });
    expect(overRes.status).toBe(502);
    expect((await overRes.json() as { error: { message: string } }).error.message).toContain('exceeded 1024 bytes');

    // 4. Mid-stream panic -> bare JSON Gemini error frame on SSE.
    await flush();
    geminiMode = 'panic';
    const panicRes = await app.request('/v1beta/models/gem-1:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'panic' }] }] }),
    });
    expect(panicRes.status).toBe(200);
    const panicText = await panicRes.text();
    expect(panicText).toContain('gemini mid-stream boom');
    expect(panicText).toContain('"status":"INTERNAL"');
    const panicErrors = await takeBackgroundErrors();
    expect(panicErrors.every(error => error instanceof Error && error.message.includes('gemini mid-stream boom'))).toBe(true);

    // 5. Mid-stream abort after usageMetadata (with inconsistent cached count) -> retains usage without RangeError.
    geminiMode = 'abort-usage';
    const abortCtrl = new AbortController();
    const abortRes = await app.request('/v1beta/models/gem-1:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'abort' }] }] }),
      signal: abortCtrl.signal,
    });
    const reader = abortRes.body!.getReader();
    await reader.read();
    abortCtrl.abort('gone');
    await reader.cancel('gone');
    await flush();
    const gemUsage = (await repo.usage.listAll()).find(u => u.model === 'gem-1');
    expect(gemUsage).toBeDefined();
    expect(tokenCountsFromUsage(gemUsage!)).toEqual({ input_cache_read: 10, output: 5 });

    // 6. Affinity roundtrip: Turn 1 wraps thoughtSignature, Turn 2 prefers matching upstream and unwraps.
    geminiMode = 'affinity';
    seenGeminiCalls.length = 0;
    const aff1 = await app.request('/v1beta/models/gem-1:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 't1' }] }] }),
    });
    const aff1Json = await aff1.json() as { candidates: Array<{ content: { role: string; parts: Array<{ text: string; thoughtSignature: string }> } }> };
    const wrappedSig = aff1Json.candidates[0]!.content.parts[0]!.thoughtSignature;
    expect(wrappedSig).not.toBe('sig-up-g1');

    seenGeminiCalls.length = 0;
    const aff2 = await app.request('/v1beta/models/gem-1:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [
          { role: 'user', parts: [{ text: 't1' }] },
          aff1Json.candidates[0]!.content,
          { role: 'user', parts: [{ text: 't2' }] },
        ],
      }),
    });
    expect(aff2.status).toBe(200);
    expect(seenGeminiCalls).toEqual(['up-g1']);
    expect(seenGeminiPayloads.at(-1)?.contents[1]?.parts?.[0]?.thoughtSignature).toBe('sig-up-g1');
    await flush();
  });

  it('validates contents, catches truncated translated streams, distinguishes prompt-block from Ok errors, honors abort-first encoding, and avoids double-wrapping on affinity throw', async () => {
    // 1. Truncated translated Gemini stream (no finishReason) caught at both streaming & non-streaming encode.
    const truncatedTranslatedBody: ChatBodyPipeline<'geminiGenerateContent'> = chatOperationFacts<'geminiGenerateContent'>().compose('test:truncated-translated-gemini', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
        targetApi: optional<ChatTargetApi>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: chatOperationFacts<'geminiGenerateContent'>().defineStage({
        name: 'test:truncated-translated-gemini:emit',
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            auth: required<GatewayAuth>(),
            requestedModel: required<string>(),
            candidate: required<ModelCandidate>(),
            payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
            targetApi: optional<ChatTargetApi>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
        execute: async (facts, scope) => ({
          http: { status: 200, headers: [], body: null, startedAt: performance.now() },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>(
              async function* () {
                yield {
                  ok: true,
                  value: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'cut-short' }] } }] },
                };
              },
            ),
          },
          selectedCandidate: {
            upstream: facts.candidate.upstream,
            model: facts.candidate.model,
            targetApi: 'openaiChatCompletions',
          },
        }),
      }),
    });

    const truncatedApp = await setupGeminiApp({
      plugins: {},
      models: [{ upstreamId: 'up-trans', modelId: 'trans-gem', endpoints: { openaiChatCompletions: {} } }],
      bodyOverride: truncatedTranslatedBody,
    });

    const truncSse = await truncatedApp.app.request('/v1beta/models/trans-gem:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(truncSse.status).toBe(200);
    const truncSseText = await truncSse.text();
    expect(truncSseText).toContain('"status":"INTERNAL"');
    expect(truncSseText).toContain('"code":500');
    await truncatedApp.flush();
    expect(truncatedApp.dumpStubs.stored.at(-1)?.record.meta.error).toBeTruthy();

    const truncNonStream = await truncatedApp.app.request('/v1beta/models/trans-gem:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(truncNonStream.status).toBe(502);
    await truncatedApp.flush();
    expect(truncatedApp.dumpStubs.stored.at(-1)?.record.meta.error).toBeTruthy();

    // 2. Native Gemini parse validation (missing/non-array contents), prompt-block vs Ok error, and abort-first encoding.
    let mode: 'prompt-block' | 'ok-error' | 'abort-scalar' | 'abort-collect' = 'prompt-block';

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        geminiGenerateContent: createGeminiProviderPipeline(async ({ signal }, emit) => {
          if (mode === 'abort-scalar') {
            await new Promise<void>(resolve => {
              if (signal.aborted) { resolve(); return; }
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return emit.error(500, 'upstream error after abort');
          }
          if (mode === 'prompt-block') {
            return emit.stream(async function* () {
              yield { ok: true, value: { promptFeedback: { blockReason: 'SAFETY' } } };
              yield { ok: true, value: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ignored' }] }, finishReason: 'STOP' }] } };
            });
          }
          if (mode === 'ok-error') {
            return emit.stream(async function* () {
              yield { ok: true, value: { error: { code: 503, status: 'UNAVAILABLE', message: 'backend busy' } } };
            });
          }
          return emit.stream(async function* (streamSignal) {
            yield { ok: true, value: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }] } };
            await new Promise<void>(resolve => {
              if (streamSignal.aborted) { resolve(); return; }
              streamSignal.addEventListener('abort', () => resolve(), { once: true });
            });
            yield { ok: false, error: { kind: 'protocol', cause: new Error('aborted collect') } };
          });
        }),
      }),
    };

    const { app, dumpStubs, flush } = await setupGeminiApp({
      plugins,
      models: [{ upstreamId: 'up-gem', modelId: 'gemini-2.5-pro' }],
    });

    // Missing or non-array contents -> 400 INVALID_ARGUMENT (never 500 TypeError).
    const resMissingContents = await app.request('/v1beta/models/gemini-2.5-pro:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(resMissingContents.status).toBe(400);
    expect((await resMissingContents.json() as { error: { status: string } }).error.status).toBe('INVALID_ARGUMENT');

    const resBadContents = await app.request('/v1beta/models/gemini-2.5-pro:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: 'not-an-array' }),
    });
    expect(resBadContents.status).toBe(400);
    expect((await resBadContents.json() as { error: { status: string } }).error.status).toBe('INVALID_ARGUMENT');

    // Prompt-block terminates cleanly without marking dump.meta.error and stops before trailing chunks.
    mode = 'prompt-block';
    const blockCollect = await app.request('/v1beta/models/gemini-2.5-pro:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(blockCollect.status).toBe(200);
    const blockCollectJson = await blockCollect.json() as { promptFeedback?: { blockReason?: string }; candidates?: unknown };
    expect(blockCollectJson).toMatchObject({ promptFeedback: { blockReason: 'SAFETY' } });
    expect(blockCollectJson.candidates).toBeUndefined();
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();

    const blockSse = await app.request('/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(blockSse.status).toBe(200);
    const blockSseText = await blockSse.text();
    expect(blockSseText).toContain('"blockReason":"SAFETY"');
    expect(blockSseText).not.toContain('ignored');
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();

    // Ok-delivered in-band Gemini error marks dump.meta.error.
    mode = 'ok-error';
    const okErrSse = await app.request('/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(okErrSse.status).toBe(200);
    expect(await okErrSse.text()).toContain('backend busy');
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toEqual({ kind: 'failed', reason: 'UNAVAILABLE: backend busy' });

    // Client abort on pre-header scalar error -> 499 and dump.meta.error stays null.
    mode = 'abort-scalar';
    const abortScalarCtrl = new AbortController();
    const scalarPromise = app.request('/v1beta/models/gemini-2.5-pro:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      signal: abortScalarCtrl.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    abortScalarCtrl.abort('gone');
    expect((await scalarPromise).status).toBe(499);
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();

    // Client abort during non-streaming collection -> 499 and dump.meta.error stays null.
    mode = 'abort-collect';
    const abortCollectCtrl = new AbortController();
    const collectPromise = app.request('/v1beta/models/gemini-2.5-pro:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      signal: abortCollectCtrl.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    abortCollectCtrl.abort('gone');
    expect((await collectPromise).status).toBe(499);
    await flush();
    expect(dumpStubs.stored.at(-1)?.record.meta.error).toBeNull();

    // 3. Wrapper throw in wrapGeminiGenerateContentAffinityStream propagates immediately without double-wrapping pending.
    let wrapCalls = 0;
    const throwingCodec: Pick<AffinityCodec, 'wrap'> = {
      wrap: async () => {
        wrapCalls++;
        throw new Error('codec wrap boom');
      },
    };
    const items: Array<Result<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>> = [
      { ok: true, value: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'a', thoughtSignature: 'sig-1' }] } }] } },
      { ok: true, value: { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'b' }] }, finishReason: 'STOP' }] } },
    ];
    let idx = 0;
    const cursor: StreamCursor<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>> = {
      next: async () => (idx < items.length ? { done: false, value: items[idx++]! } : { done: true, value: undefined }),
      discard: () => {},
      [Symbol.asyncIterator]() { return this; },
    };
    const wrapped = wrapGeminiGenerateContentAffinityStream(cursor, {
      codec: throwingCodec,
      affinity: {
        upstreamId: 'up-1',
        modelId: 'gemini-2.5-pro',
        opaqueBlobCompatibilityIdentity: { upstreamId: 'up-1', key: 'gemini-2.5-pro' },
      },
    });
    await expect(wrapped.next()).rejects.toThrow('codec wrap boom');
    expect(wrapCalls).toBe(1);
  });
});

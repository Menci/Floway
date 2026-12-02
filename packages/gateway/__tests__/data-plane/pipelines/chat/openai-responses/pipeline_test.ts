import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../../../src/data-plane/http/serve-pipeline-http.ts';
import type { ModelCandidate } from '../../../../../src/data-plane/models/resolution.ts';
import {
  chatOperationFacts,
  type ChatBodyPipeline,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createOpenAIResponsesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/body.ts';
import { createOpenAIResponsesHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/http.ts';
import {
  createOpenAIResponsesWebSocketEntry,
  createOpenAIResponsesWsSession,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/websocket.ts';
import {
  gatewayOperationFacts,
  type AlphaSearchOperationEntry,
  type ChatTargetApi,
  type GatewayAuth,
  type GatewaySubRequestEntries,
  type LocalWebSearchQueryEntry,
  type OpenAIImagesEditsOperationEntry,
  type OpenAIImagesGenerationsOperationEntry,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import type { WebSearchBackendResult } from '../../../../../src/data-plane/pipelines/common/lib/web-search-types.ts';
import type { GatewayServices } from '../../../../../src/data-plane/pipelines/common/services.ts';
import {
  localWebSearchFetchPageEntry,
  localWebSearchQueryEntry,
} from '../../../../../src/data-plane/pipelines/search/local-web-search/operation.ts';
import {
  createOpenAIResponsesWebSocketEvents,
  type OpenAIResponsesWebSocketSocket,
} from '../../../../../src/data-plane/websocket/serve-openai-responses-ws.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import type { AuthedContext, AuthVars } from '../../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../../src/repo/types.ts';
import { tokenCountsFromUsage } from '../../../../../src/repo/usage-metrics.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import { createStrictWaitUntil } from '../../strict-wait-until.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  defineFacts,
  optional,
  required,
  type Deferred,
  type Result,
} from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { JsonObject, ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  OpenAIImagesEditsPayload,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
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

const SERVER_SECRET = '78'.repeat(32);
const ALL_FLAGS_OFF = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;
// Valid 1x1 GIF89a image (triggers ImageProcessor GIF -> WebP transcode on image edits).
const TINY_GIF_BASE64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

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
  id: 'key_oai_resp',
  userId,
  name: 'oai-resp',
  key: 'sk-oai-resp',
  serverSecret: SERVER_SECRET,
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
  openaiResponsesRetentionSeconds: 86400,
  ...overrides,
});

const createStubPlugin = (kind: UpstreamKind, pipelines: UpstreamPipelines): UpstreamPlugin => ({
  kind,
  defaultFlags: ALL_FLAGS_OFF,
  pipelines,
  getModels: async () => [],
});

const createResponsesProvider = (
  handler: (
    facts: {
      readonly 'http.headers': HttpHeaders;
      readonly payload: CanonicalOpenAIResponsesPayload;
    },
    emit: {
      readonly stream: (
        gen: (signal: AbortSignal) => AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>, void, unknown>,
      ) => { readonly http: HttpResponseFact; readonly outcome: UpstreamOutcome<'openaiResponses'> };
    },
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiResponses'>;
  }>,
): UpstreamPipeline<'openaiResponses'> =>
  upstreamOperationFacts<'openaiResponses'>().compose('stub:openai-responses', {
    entry: upstreamEntrySlots<'openaiResponses'>(),
    exit: upstreamExitSlots<'openaiResponses'>(),
    stages: [],
    ending: upstreamOperationFacts<'openaiResponses'>().defineStage({
      name: 'stub:openai-responses:dial',
      request: { needs: upstreamEntrySlots<'openaiResponses'>() },
      return: { provides: upstreamExitSlots<'openaiResponses'>() },
      execute: async (facts, scope) => await handler(facts, {
        stream: gen => ({
          http: { status: 200, headers: [], body: null, startedAt: performance.now() },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(
              producer => gen(producer.signal),
            ),
          },
        }),
      }),
    }),
  });

const unusedBody = <Op extends ChatTargetApi>(): (() => ChatBodyPipeline<Op>) => {
  const space = chatOperationFacts<Op>();
  const stub = space.compose(`stub:unused:${Math.random().toString(36).slice(2)}`, {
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
      name: 'stub:unused:exec',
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
      execute: async () => {
        throw new Error('Unexpected target translation');
      },
    }),
  });
  return () => stub;
};

const baseSubRequests = (overrides: Partial<GatewaySubRequestEntries> = {}): GatewaySubRequestEntries => ({
  imageGenerations: (() => {
    throw new Error('unexpected imageGenerations');
  }) as unknown as OpenAIImagesGenerationsOperationEntry,
  imageEdits: (() => {
    throw new Error('unexpected imageEdits');
  }) as unknown as OpenAIImagesEditsOperationEntry,
  alphaSearch: (() => {
    throw new Error('unexpected alphaSearch');
  }) as unknown as GatewaySubRequestEntries['alphaSearch'],
  localWebSearchQuery: localWebSearchQueryEntry,
  localWebSearchFetchPage: localWebSearchFetchPageEntry,
  ...overrides,
});

const completedMessageEvents = (
  id: string,
  model: string,
  text: string,
  usage: NonNullable<OpenAIResponsesResultEx['usage']>,
): readonly OpenAIResponsesStreamEventEx[] => {
  const item = {
    type: 'message' as const,
    id: `msg_${id}`,
    role: 'assistant' as const,
    status: 'completed' as const,
    content: [{ type: 'output_text' as const, text, annotations: [] }],
  };
  const response: OpenAIResponsesResultEx = {
    id,
    object: 'response',
    model,
    status: 'completed',
    error: null,
    incomplete_details: null,
    output: [item],
    usage,
  };
  return [
    { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', sequence_number: 2, item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item },
    { type: 'response.completed', sequence_number: 4, response },
  ];
};

describe('chat/openai-responses pipeline', () => {
  it('handles HTTP streaming & non-streaming, #799 shaping, #801 usage normalization, response.incomplete error performance, stateful previous_response_id, and collect byte overflow', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const model: UpstreamModel = {
      id: 'gpt-5-shaped',
      upstreamModelId: 'gpt-5-shaped',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [
        'rewrite-all-system-to-user',
        'usage-exclusive-cached-tokens',
        'openai-responses-store-false',
        'strip-prompt-cache-key',
        'disable-reasoning-on-forced-tool-choice',
      ] satisfies readonly FlagId[],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-resp', name: 'Responses' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    let mode: 'normal' | 'incomplete-error' | 'incomplete-max-tokens' | 'panic' | 'huge' = 'normal';
    let turn = 0;
    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiResponses: createResponsesProvider(async ({ payload }, emit) => {
          seenPayloads.push(payload);
          const id = `resp_up_${++turn}`;
          return emit.stream(async function* () {
            if (mode === 'panic') {
              yield {
                ok: true,
                value: {
                  type: 'response.created',
                  sequence_number: 0,
                  response: {
                    id,
                    object: 'response',
                    model: 'gpt-5-shaped',
                    status: 'in_progress',
                    error: null,
                    incomplete_details: null,
                    output: [],
                  },
                },
              };
              throw new Error('responses mid-stream panic');
            }
            if (mode === 'incomplete-error') {
              const response: OpenAIResponsesResultEx = {
                id,
                object: 'response',
                model: 'gpt-5-shaped',
                status: 'incomplete',
                output: [],
                error: { code: 'server_error', message: 'in-band incomplete error' },
                incomplete_details: { reason: 'content_filter' },
                usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
              };
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', error: null } } };
              yield { ok: true, value: { type: 'response.incomplete', sequence_number: 1, response } };
              return;
            }
            if (mode === 'incomplete-max-tokens') {
              const response: OpenAIResponsesResultEx = {
                id,
                object: 'response',
                model: 'gpt-5-shaped',
                status: 'incomplete',
                output: [],
                error: null,
                incomplete_details: { reason: 'max_output_tokens' },
                usage: { input_tokens: 10, output_tokens: 16, total_tokens: 26 },
              };
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress' } } };
              yield { ok: true, value: { type: 'response.incomplete', sequence_number: 1, response } };
              return;
            }
            const text = mode === 'huge' ? 'z'.repeat(8192) : `Hello turn ${turn}`;
            // Exclusive cached tokens: input_tokens=30, cached_tokens=20, output=8, total=58 -> normalized input_tokens=50.
            for (const event of completedMessageEvents(id, 'gpt-5-shaped', text, {
              input_tokens: 30,
              input_tokens_details: { cached_tokens: 20 },
              output_tokens: 8,
              total_tokens: 58,
            })) {
              yield { ok: true, value: event };
            }
          });
        }),
      }),
    };

    const body = createOpenAIResponsesBodyPipeline({
      plugins,
      targets: {
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        anthropicMessages: unusedBody<'anthropicMessages'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: baseSubRequests(),
    });
    const entry = asEntry(createOpenAIResponsesHttpPipeline({
      body,
      encode: { maxCollectBytes: 4096 },
    }));

    const bg = createStrictWaitUntil();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/responses', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiResponses.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));

    // 1. Streaming SSE with shaping flags, x-reasoning-included header, [DONE], and #801 normalization.
    const sseRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-shaped',
        stream: true,
        store: true,
        instructions: 'System directive',
        prompt_cache_key: 'cache-key-1',
        safety_identifier: 'safety-1',
        reasoning: { effort: 'high' },
        tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: {} } }],
        tool_choice: 'required',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First turn' }] }],
      }),
    });
    expect(sseRes.status, await sseRes.clone().text()).toBe(200);
    expect(sseRes.headers.get('x-reasoning-included')).toBe('true');
    const sseText = await sseRes.text();
    expect(sseText).toContain('Hello turn 1');
    expect(sseText).toContain('data: [DONE]');

    // Verify shaping flags on egress payload.
    expect(seenPayloads[0]?.instructions).toBe('');
    expect(seenPayloads[0]?.store).toBe(false);
    expect(seenPayloads[0]?.prompt_cache_key).toBeUndefined();
    expect(seenPayloads[0]?.reasoning).toEqual({ effort: 'none' });
    expect(JSON.stringify(seenPayloads[0]?.input)).toContain('System directive');

    await bg.drainAndExpectNoErrors();
    const firstTurnUsage = await repo.usage.listAll();
    // Normalized #801 usage on turn 1: input = 30 (uncached), input_cache_read = 20, output = 8.
    expect(firstTurnUsage).toHaveLength(1);
    expect(tokenCountsFromUsage(firstTurnUsage[0]!).input).toBe(30);
    expect(tokenCountsFromUsage(firstTurnUsage[0]!).input_cache_read).toBe(20);
    expect(tokenCountsFromUsage(firstTurnUsage[0]!).output).toBe(8);

    // 2. Non-streaming stateful turn 1 (store: true) followed by previous_response_id turn 2.
    const turn1Res = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-shaped',
        stream: false,
        store: true,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Remember secret 42' }] }],
      }),
    });
    expect(turn1Res.status).toBe(200);
    expect(turn1Res.headers.get('x-reasoning-included')).toBe('true');
    const turn1Json = await turn1Res.json() as OpenAIResponsesResultEx;
    expect(turn1Json.status).toBe('completed');
    // Normalized exclusive cached tokens: 30 + 20 = 50 total input tokens.
    expect(turn1Json.usage?.input_tokens).toBe(50);

    const turn2Res = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-shaped',
        stream: false,
        previous_response_id: turn1Json.id,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What was the secret?' }] }],
      }),
    });
    expect(turn2Res.status).toBe(200);
    expect(JSON.stringify(seenPayloads[2]?.input)).toContain('Remember secret 42');
    expect(JSON.stringify(seenPayloads[2]?.input)).toContain('Hello turn 2');

    // 3. Unknown previous_response_id -> verbatim 400 previous_response_not_found without dialing.
    const countBeforeMissing = seenPayloads.length;
    const missingRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-shaped',
        stream: false,
        previous_response_id: 'resp_unknown_xyz',
        input: 'hi',
      }),
    });
    expect(missingRes.status).toBe(400);
    expect((await missingRes.json() as { error: { code: string } }).error.code).toBe('previous_response_not_found');
    expect(seenPayloads).toHaveLength(countBeforeMissing);

    // 4. response.incomplete with non-null error records performance failure, while error: null does not.
    await bg.drainAndExpectNoErrors();
    const errorsBefore = (await repo.performance.listAll()).reduce((sum, row) => sum + row.errorsWithOutput + row.errorsNoOutput, 0);

    mode = 'incomplete-max-tokens';
    const maxTokRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-shaped', stream: false, input: 'truncated by budget' }),
    });
    expect(maxTokRes.status).toBe(200);
    await bg.drainAndExpectNoErrors();
    const errorsAfterMaxTok = (await repo.performance.listAll()).reduce((sum, row) => sum + row.errorsWithOutput + row.errorsNoOutput, 0);
    expect(errorsAfterMaxTok).toBe(errorsBefore);

    mode = 'incomplete-error';
    const inBandErrRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-shaped', stream: false, input: 'in-band error' }),
    });
    expect(inBandErrRes.status).toBe(200);
    await bg.drainAndExpectNoErrors();
    const errorsAfterInBand = (await repo.performance.listAll()).reduce((sum, row) => sum + row.errorsWithOutput + row.errorsNoOutput, 0);
    expect(errorsAfterInBand).toBeGreaterThan(errorsAfterMaxTok);

    // 5. Mid-stream panic emits SSE error frame via onPanic.
    mode = 'panic';
    const panicRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-shaped', stream: true, input: 'panic' }),
    });
    expect(panicRes.status).toBe(200);
    const panicText = await panicRes.text();
    expect(panicText).toContain('responses mid-stream panic');
    const panicErrors = await bg.takeErrors();
    expect(panicErrors.every(error => error instanceof Error && error.message.includes('responses mid-stream panic'))).toBe(true);

    // 6. Cheap byte bound overflow returns 502 error JSON without RangeError.
    mode = 'huge';
    const hugeRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-shaped', stream: false, input: 'big' }),
    });
    expect(hugeRes.status).toBe(502);
    expect((await hugeRes.json() as { error: { message: string } }).error.message).toContain('maximum buffer size');

    await bg.drainAndExpectNoErrors();
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(tokenCountsFromUsage(usageRows[0]!).input).toBe(140);
    expect(tokenCountsFromUsage(usageRows[0]!).input_cache_read).toBe(80);
    expect(tokenCountsFromUsage(usageRows[0]!).output).toBe(50);
  });

  it('runs WebSocket turns, generate: false warmup (zero dial, zero usage, snapshot committed), and response.interrupt via real WS adapter', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);

    const model: UpstreamModel = {
      id: 'gpt-5-ws',
      upstreamModelId: 'gpt-5-ws',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-ws', name: 'WS' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const seenDial: Array<{ readonly headers: HttpHeaders; readonly payload: CanonicalOpenAIResponsesPayload }> = [];
    let interruptTurnHold: (() => void) | undefined;
    let interruptSignalAborted = false;
    let mode: 'normal' | 'hold-for-interrupt' = 'normal';

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiResponses: createResponsesProvider(async (facts, emit) => {
          seenDial.push({ headers: facts['http.headers'], payload: facts.payload });
          return emit.stream(async function* (signal) {
            if (mode === 'hold-for-interrupt') {
              const onAbort = () => {
                interruptSignalAborted = true;
                interruptTurnHold?.();
              };
              if (signal.aborted) {
                interruptSignalAborted = true;
                return;
              }
              signal.addEventListener('abort', onAbort, { once: true });
              yield {
                ok: true,
                value: {
                  type: 'response.created',
                  sequence_number: 0,
                  response: {
                    id: 'resp_up_int',
                    object: 'response',
                    model: 'gpt-5-ws',
                    status: 'in_progress',
                    error: null,
                    incomplete_details: null,
                    output: [],
                  },
                },
              };
              yield {
                ok: true,
                value: {
                  type: 'response.output_item.added',
                  sequence_number: 1,
                  output_index: 0,
                  item: { type: 'message', id: 'msg_partial', role: 'assistant', status: 'in_progress', content: [] },
                },
              };
              if (signal.aborted) {
                interruptSignalAborted = true;
                return;
              }
              await new Promise<void>(resolve => {
                interruptTurnHold = resolve;
              });
              return;
            }
            for (const event of completedMessageEvents('resp_up_ws', 'gpt-5-ws', 'WS reply', {
              input_tokens: 12,
              output_tokens: 4,
              total_tokens: 16,
            })) {
              yield { ok: true, value: event };
            }
          });
        }),
      }),
    };

    const body = createOpenAIResponsesBodyPipeline({
      plugins,
      targets: {
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        anthropicMessages: unusedBody<'anthropicMessages'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: baseSubRequests(),
    });
    const wsEntry = createOpenAIResponsesWebSocketEntry({ body });

    const bg = createStrictWaitUntil();
    const sentFrames: Array<Record<string, unknown>> = [];
    const frameWaiters: Array<() => void> = [];
    const socket: OpenAIResponsesWebSocketSocket = {
      readyState: 1,
      send: data => {
        sentFrames.push(JSON.parse(data) as Record<string, unknown>);
        for (const waiter of frameWaiters.splice(0)) waiter();
      },
    };
    const waitForFrame = async (predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
      for (;;) {
        const found = sentFrames.find(predicate);
        if (found !== undefined) return found;
        await new Promise<void>(resolve => {
          frameWaiters.push(resolve);
        });
      }
    };

    let responseCounter = 0;
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    let wsHandlers!: ReturnType<typeof createOpenAIResponsesWebSocketEvents>;
    app.get('/v1/responses', c => {
      wsHandlers = createOpenAIResponsesWebSocketEvents(c as unknown as AuthedContext, {
        entry: wsEntry,
        plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
        createSession: () => createOpenAIResponsesWsSession(repo),
        repo,
        runtimeLocation: 'TEST',
        reauthenticate: async () => true,
        createResponseId: () => `resp_ws_${++responseCounter}`,
        waitUntil: bg.waitUntil,
      });
      return c.text('upgraded');
    });

    await app.request('/v1/responses', {
      method: 'GET',
      headers: { authorization: 'Bearer sk-oai-resp', 'x-api-key': 'sk-oai-resp' },
    });

    // 1. generate: false warmup commits snapshot with zero upstream dial and zero usage row.
    wsHandlers.onMessage({
      data: JSON.stringify({
        type: 'response.create',
        event_id: 'evt_warmup',
        model: 'gpt-5-ws',
        generate: false,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Warmup context' }] }],
      }),
    }, socket);
    const warmupDone = await waitForFrame(frame => frame.type === 'response.completed' && frame.event_id === 'evt_warmup');
    expect((warmupDone.response as OpenAIResponsesResultEx).id).toBe('resp_ws_1');
    expect(seenDial).toHaveLength(0);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(await repo.performance.listAll()).toHaveLength(0);
    const warmupUsage = await repo.usage.listAll();
    expect(warmupUsage).toHaveLength(1);
    expect(warmupUsage[0]!.requests).toBe(1);
    expect(warmupUsage[0]!.metrics).toEqual([]);

    // 2. Follow-up turn referencing warmup previous_response_id expands warmup input and strips auth headers.
    wsHandlers.onMessage({
      data: JSON.stringify({
        type: 'response.create',
        event_id: 'evt_turn2',
        model: 'gpt-5-ws',
        previous_response_id: 'resp_ws_1',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Use warmup' }] }],
      }),
    }, socket);
    await waitForFrame(frame => frame.type === 'response.completed' && frame.event_id === 'evt_turn2');
    expect(seenDial).toHaveLength(1);
    expect(getHeader(seenDial[0]!.headers, 'authorization')).toBeUndefined();
    expect(getHeader(seenDial[0]!.headers, 'x-api-key')).toBeUndefined();
    expect(JSON.stringify(seenDial[0]!.payload.input)).toContain('Warmup context');

    // 3. response.interrupt mid-turn emits accepted, item interrupted, and incomplete with reason='interrupted'.
    mode = 'hold-for-interrupt';
    wsHandlers.onMessage({
      data: JSON.stringify({
        type: 'response.create',
        event_id: 'evt_turn3',
        model: 'gpt-5-ws',
        previous_response_id: 'resp_ws_2',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Stream slowly' }] }],
      }),
    }, socket);
    await waitForFrame(frame => frame.type === 'response.output_item.added' && frame.event_id === 'evt_turn3');

    wsHandlers.onMessage({
      data: JSON.stringify({
        type: 'response.interrupt',
        event_id: 'evt_int',
        response_id: 'resp_ws_3',
        mode: 'discard_partial_items',
      }),
    }, socket);
    const interruptedIncomplete = await waitForFrame(frame => frame.type === 'response.incomplete' && frame.event_id === 'evt_turn3');
    expect(sentFrames.some(frame => frame.type === 'response.interrupt.accepted')).toBe(true);
    expect(sentFrames.some(frame => frame.type === 'response.output_item.interrupted')).toBe(true);
    expect((interruptedIncomplete.response as OpenAIResponsesResultEx).incomplete_details).toEqual({ reason: 'interrupted' });
    expect(interruptSignalAborted).toBe(true);
    interruptTurnHold?.();

    wsHandlers.onClose({}, socket);
    await bg.drainAndExpectNoErrors();
  });

  it('runs hosted web-search ReAct rounds (isolated sub-requests, parallel panic cleanup) and hosted image generation/edits (GIF -> WebP transcode, SSE terminal Err code/type, round-2 panic & abort)', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);
    await repo.webSearchConfig.save({
      backend: 'tavily',
      tavily: { apiKey: 'tvly-test-key' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
    });

    const model: UpstreamModel = {
      id: 'gpt-5-hosted',
      upstreamModelId: 'gpt-5-hosted',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [
        'openai-responses-web-search-shim',
        'openai-responses-image-generation-shim',
      ] as readonly FlagId[],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-hosted', name: 'Hosted' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const subRequestObservations: Array<{ readonly dumpNull: boolean; readonly unwrapped: boolean; readonly query: string }> = [];
    let webSearchMode: 'ok' | 'parallel-panic' | 'abort-during-tool' = 'ok';
    let siblingAbortedOnPanic = false;
    const externalAbort: { trigger?: () => void } = {};

    const stubSearchSpace = defineFacts<
      {
        readonly auth: GatewayAuth;
        readonly backend: unknown;
        readonly backendName: string;
        readonly request: { readonly query: string };
      },
      { readonly result: WebSearchBackendResult },
      GatewayServices
    >();
    const stubLocalSearchQuery = asEntry(stubSearchSpace.compose('test:hosted-web-search:query', {
      entry: {
        auth: required<GatewayAuth>(),
        backend: required<unknown>(),
        backendName: required<string>(),
        request: required<{ readonly query: string }>(),
      },
      exit: { result: required<WebSearchBackendResult>() },
      stages: [],
      ending: stubSearchSpace.defineStage({
        name: 'test:hosted-web-search:exec',
        request: {
          needs: {
            auth: required<GatewayAuth>(),
            backend: required<unknown>(),
            backendName: required<string>(),
            request: required<{ readonly query: string }>(),
          },
        },
        return: { provides: { result: required<WebSearchBackendResult>() } },
        execute: async (facts, scope) => {
          subRequestObservations.push({
            dumpNull: scope.services.dump === undefined,
            unwrapped: scope.services.fetcher === scope.services.unwrappedFetcher,
            query: facts.request.query,
          });
          if (webSearchMode === 'parallel-panic') {
            if (facts.request.query === 'boom') {
              throw new Error('parallel web search query panic');
            }
            // Sibling stays pending until aborted by sibling cleanup before producer exit.
            await new Promise<void>(resolve => {
              scope.signal.addEventListener('abort', () => {
                siblingAbortedOnPanic = true;
                resolve();
              }, { once: true });
            });
            return { result: { type: 'error', errorCode: 'unavailable', message: 'aborted' } };
          }
          if (webSearchMode === 'abort-during-tool') {
            externalAbort.trigger?.();
            return { result: { type: 'ok', results: [] } };
          }
          return {
            result: {
              type: 'ok',
              results: [
                {
                  title: `Result for ${facts.request.query}`,
                  source: `https://example.com/${encodeURIComponent(facts.request.query)}`,
                  content: [{ type: 'text', text: `Snippet for ${facts.request.query}` }],
                },
              ],
            },
          };
        },
      }),
    })) as unknown as LocalWebSearchQueryEntry;

    let imageMode: 'gen-stream' | 'gen-sse-err' = 'gen-stream';
    const seenImageEdits: OpenAIImagesEditsPayload[] = [];
    const seenImageGenerations: OpenAIImagesGenerationsPayload[] = [];

    const imgGenSpace = gatewayOperationFacts<'openaiImagesGenerations'>();
    const stubImageGenerations: OpenAIImagesGenerationsOperationEntry = asEntry(imgGenSpace.compose('test:sub-image-gen', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        payload: required<OpenAIImagesGenerationsPayload>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
      },
      stages: [],
      ending: imgGenSpace.defineStage({
        name: 'test:sub-image-gen:exec',
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            auth: required<GatewayAuth>(),
            requestedModel: required<string>(),
            payload: required<OpenAIImagesGenerationsPayload>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
          },
        },
        execute: async (facts, scope) => {
          seenImageGenerations.push(facts.payload);
          return {
            http: { status: 200, headers: [], body: null, startedAt: performance.now() },
            outcome: {
              kind: 'stream',
              stream: scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError<HttpStreamError>>(async function* () {
                if (imageMode === 'gen-sse-err') {
                  yield {
                    ok: false,
                    error: {
                      kind: 'protocol',
                      cause: new Error('moderation blocked'),
                      event: {
                        type: 'error',
                        error: {
                          type: 'image_generation_user_error',
                          code: 'moderation_blocked',
                          message: 'Safety system rejected prompt.',
                        },
                      } as unknown as JsonObject,
                    },
                  };
                  return;
                }
                yield {
                  ok: true,
                  value: {
                    event: 'image_generation.partial_image',
                    data: {
                      type: 'image_generation.partial_image',
                      partial_image_index: 0,
                      b64_json: 'PARTIAL_B64',
                      output_format: 'png',
                    },
                  },
                };
                yield {
                  ok: true,
                  value: {
                    event: 'image_generation.completed',
                    data: {
                      type: 'image_generation.completed',
                      b64_json: 'FINAL_GEN_B64',
                      output_format: 'png',
                      quality: 'high',
                      size: '1024x1024',
                    },
                  },
                };
              }),
            },
          };
        },
      }),
    }));

    const imgEditsSpace = gatewayOperationFacts<'openaiImagesEdits'>();
    const stubImageEdits: OpenAIImagesEditsOperationEntry = asEntry(imgEditsSpace.compose('test:sub-image-edits', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        payload: required<OpenAIImagesEditsPayload>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
      },
      stages: [],
      ending: imgEditsSpace.defineStage({
        name: 'test:sub-image-edits:exec',
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            auth: required<GatewayAuth>(),
            requestedModel: required<string>(),
            payload: required<OpenAIImagesEditsPayload>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
          },
        },
        execute: async facts => {
          seenImageEdits.push(facts.payload);
          return {
            http: { status: 200, headers: [], body: null, startedAt: performance.now() },
            outcome: {
              kind: 'result',
              value: {
                data: [{ b64_json: 'EDITED_WEBP_RESULT' }],
                output_format: 'png',
              },
            },
          };
        },
      }),
    }));

    let transcodeCalls = 0;
    const mockImageProcessor: ImageProcessor = {
      compressToWebp: async () => {
        transcodeCalls += 1;
        return new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
      },
    };

    let scenario: 'web-search-2-rounds' | 'web-search-parallel-panic' | 'web-search-round2-panic' | 'web-search-abort-before-round2' | 'image-gen' | 'image-gen-sse-err' | 'image-edit-gif' = 'web-search-2-rounds';
    let dialCount = 0;

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiResponses: createResponsesProvider(async (_facts, emit) => {
          const round = ++dialCount;
          if (scenario === 'web-search-round2-panic' && round === 2) {
            throw new Error('round 2 downstream panic');
          }
          return emit.stream(async function* () {
            if (round === 1 && (
              scenario === 'web-search-2-rounds'
              || scenario === 'web-search-parallel-panic'
              || scenario === 'web-search-round2-panic'
              || scenario === 'web-search-abort-before-round2'
            )) {
              const args = scenario === 'web-search-parallel-panic'
                ? JSON.stringify({ search_query: [{ q: 'boom' }, { q: 'slow-sibling' }] })
                : JSON.stringify({ search_query: [{ q: 'alpha' }, { q: 'beta' }] });
              const fnCall = {
                type: 'function_call' as const,
                id: 'fc_ws_1',
                call_id: 'call_ws_1',
                name: 'web_search',
                arguments: args,
                status: 'completed' as const,
              };
              const response: OpenAIResponsesResultEx = {
                id: 'resp_round_1',
                object: 'response',
                model: 'gpt-5-hosted',
                status: 'completed',
                error: null,
                incomplete_details: null,
                output: [fnCall],
                usage: { input_tokens: 15, output_tokens: 10, total_tokens: 25 },
              };
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } } };
              yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...fnCall, arguments: '', status: 'in_progress' } } };
              yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: fnCall } };
              yield { ok: true, value: { type: 'response.completed', sequence_number: 3, response } };
              return;
            }

            if (round === 1 && (scenario === 'image-gen' || scenario === 'image-gen-sse-err' || scenario === 'image-edit-gif')) {
              const fnCall = {
                type: 'function_call' as const,
                id: 'fc_img_1',
                call_id: 'call_img_1',
                name: 'image_generation',
                arguments: JSON.stringify({ prompt: 'a sunset over mountains' }),
                status: 'completed' as const,
              };
              const response: OpenAIResponsesResultEx = {
                id: 'resp_img_round_1',
                object: 'response',
                model: 'gpt-5-hosted',
                status: 'completed',
                error: null,
                incomplete_details: null,
                output: [fnCall],
                usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 },
              };
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } } };
              yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...fnCall, arguments: '', status: 'in_progress' } } };
              yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: fnCall } };
              yield { ok: true, value: { type: 'response.completed', sequence_number: 3, response } };
              return;
            }

            // Round 2 completion.
            for (const event of completedMessageEvents('resp_round_2', 'gpt-5-hosted', 'Final synthesized answer', {
              input_tokens: 25,
              output_tokens: 12,
              total_tokens: 37,
            })) {
              yield { ok: true, value: event };
            }
          });
        }),
      }),
    };

    const body = createOpenAIResponsesBodyPipeline({
      plugins,
      targets: {
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        anthropicMessages: unusedBody<'anthropicMessages'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: baseSubRequests({
        localWebSearchQuery: stubLocalSearchQuery,
        imageGenerations: stubImageGenerations,
        imageEdits: stubImageEdits,
      }),
    });
    const entry = asEntry(createOpenAIResponsesHttpPipeline({ body }));

    const bg = createStrictWaitUntil();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/responses', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiResponses.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      imageProcessor: mockImageProcessor,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));

    // 1. Hosted web search ReAct round 1 -> 2 parallel queries -> round 2 final answer + combined usage.
    scenario = 'web-search-2-rounds';
    webSearchMode = 'ok';
    dialCount = 0;
    const wsRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-hosted',
        stream: false,
        tools: [{ type: 'web_search' }],
        include: ['web_search_call.results'],
        input: 'Search alpha and beta',
      }),
    });
    expect(wsRes.status, await wsRes.clone().text()).toBe(200);
    const wsJson = await wsRes.json() as OpenAIResponsesResultEx;
    expect(dialCount).toBe(2);
    expect(subRequestObservations).toHaveLength(2);
    expect(subRequestObservations.every(o => o.dumpNull && o.unwrapped)).toBe(true);
    expect(wsJson.output.some(item => item.type === 'web_search_call' && item.status === 'completed')).toBe(true);
    expect(wsJson.usage?.input_tokens).toBe(40);
    expect(wsJson.usage?.output_tokens).toBe(22);
    await bg.drainAndExpectNoErrors();

    // 2. Parallel multi-query panic: sibling aborted and discarded before producer exit, error surfaces cleanly.
    scenario = 'web-search-parallel-panic';
    webSearchMode = 'parallel-panic';
    dialCount = 0;
    siblingAbortedOnPanic = false;
    const parallelPanicRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-hosted',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'Trigger parallel panic',
      }),
    });
    expect(parallelPanicRes.status).toBe(200);
    const parallelPanicText = await parallelPanicRes.text();
    expect(parallelPanicText).toContain('parallel web search query panic');
    expect(siblingAbortedOnPanic).toBe(true);
    const parallelErrors = await bg.takeErrors();
    expect(parallelErrors.every(error => error instanceof Error && error.message.includes('parallel web search query panic'))).toBe(true);

    // 3. Round 2 stage panic propagates cleanly via onPanic SSE error frame without leaked calls.
    scenario = 'web-search-round2-panic';
    webSearchMode = 'ok';
    dialCount = 0;
    const r2PanicRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-hosted',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'Trigger round 2 panic',
      }),
    });
    expect(r2PanicRes.status).toBe(200);
    const r2PanicText = await r2PanicRes.text();
    expect(r2PanicText).toContain('round 2 downstream panic');
    expect(dialCount).toBe(2);
    const round2Errors = await bg.takeErrors();
    expect(round2Errors.every(error => error instanceof Error && error.message.includes('round 2 downstream panic'))).toBe(true);

    // 4. External abort during tool execution prevents Round 2 from dialing.
    scenario = 'web-search-abort-before-round2';
    webSearchMode = 'abort-during-tool';
    dialCount = 0;
    const abortController = new AbortController();
    externalAbort.trigger = () => abortController.abort();
    const abortedRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-hosted',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'Abort before round 2',
      }),
      signal: abortController.signal,
    });
    await abortedRes.text().catch(() => undefined);
    expect(dialCount).toBe(1);

    // 5. Hosted image generation with partial_images: 1 streams partial + completed.
    scenario = 'image-gen';
    imageMode = 'gen-stream';
    dialCount = 0;
    const imgGenRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-hosted',
        stream: true,
        tools: [{ type: 'image_generation', partial_images: 1 }],
        input: 'Draw a sunset',
      }),
    });
    expect(imgGenRes.status).toBe(200);
    const imgGenSse = await imgGenRes.text();
    expect(imgGenSse).toContain('response.image_generation_call.partial_image');
    expect(imgGenSse).toContain('PARTIAL_B64');
    expect(imgGenSse).toContain('FINAL_GEN_B64');
    expect(seenImageGenerations).toHaveLength(1);

    // 6. Image generation SSE terminal Err extracts code & type into failed image_generation_call item.
    scenario = 'image-gen-sse-err';
    imageMode = 'gen-sse-err';
    dialCount = 0;
    const imgErrRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-hosted',
        stream: false,
        tools: [{ type: 'image_generation', partial_images: 1 }],
        input: 'Blocked prompt',
      }),
    });
    expect(imgErrRes.status).toBe(200);
    const imgErrJson = await imgErrRes.json() as OpenAIResponsesResultEx;
    const failedImgItem = imgErrJson.output.find(item => item.type === 'image_generation_call');
    expect(failedImgItem).toMatchObject({
      type: 'image_generation_call',
      status: 'failed',
      result: null,
      error: {
        code: 'moderation_blocked',
        type: 'image_generation_user_error',
      },
    });

    // 7. Image edits with GIF inline input transcodes via services.imageProcessor -> MultipartFile image/webp (not Blob).
    scenario = 'image-edit-gif';
    dialCount = 0;
    const imgEditRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-hosted',
        stream: false,
        tools: [{ type: 'image_generation', action: 'edit' }],
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Make this brighter' },
              { type: 'input_image', image_url: `data:image/gif;base64,${TINY_GIF_BASE64}` },
            ],
          },
        ],
      }),
    });
    expect(imgEditRes.status).toBe(200);
    expect(transcodeCalls).toBe(1);
    expect(seenImageEdits).toHaveLength(1);
    const firstEditImage = seenImageEdits[0]!.images[0]!;
    expect(firstEditImage.type).toBe('upload');
    if (firstEditImage.type === 'upload') {
      expect(firstEditImage.file.mediaType).toBe('image/webp');
      expect(firstEditImage.file.bytes).toBeInstanceOf(Uint8Array);
    }

    await bg.drainAndExpectNoErrors();
  });

  it('threads liveInput into multi-round alphaSearch and returns 499 on abort-first scalar & collection errors', async () => {
    installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey = buildApiKey(user.id);
    await repo.apiKeys.save(apiKey);
    await repo.webSearchConfig.save({
      backend: 'disabled',
      tavily: { apiKey: '' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: {
        enabled: true,
        upstreamId: 'up-alpha',
        model: 'gpt-5-alpha',
      },
    });

    const hostedModel: UpstreamModel = {
      id: 'gpt-5-alpha-host',
      upstreamModelId: 'gpt-5-alpha-host',
      limits: {},
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: ['openai-responses-web-search-shim'],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-alpha-host', name: 'Alpha Host' }),
      modelsWrite: {
        models: [{ model: hostedModel, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const seenAlphaInputs: JsonObject['input'][] = [];
    const alphaSpace = defineFacts<
      {
        readonly 'http.headers': HttpHeaders;
        readonly auth: GatewayAuth;
        readonly requestedModel: string;
        readonly upstreamId: string;
        readonly payload: JsonObject;
      },
      {
        readonly http: HttpResponseFact | null;
        readonly outcome: UpstreamOutcome<'alphaSearch'>;
      },
      GatewayServices
    >();
    const stubAlphaSearch: AlphaSearchOperationEntry = asEntry(alphaSpace.compose('test:sub-alpha-search', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        upstreamId: required<string>(),
        payload: required<JsonObject>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
      },
      stages: [],
      ending: alphaSpace.defineStage({
        name: 'test:sub-alpha-search:exec',
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            auth: required<GatewayAuth>(),
            requestedModel: required<string>(),
            upstreamId: required<string>(),
            payload: required<JsonObject>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'alphaSearch'>>(),
          },
        },
        execute: async facts => {
          seenAlphaInputs.push(facts.payload.input);
          return {
            http: { status: 200, headers: [], body: null, startedAt: performance.now() },
            outcome: {
              kind: 'result',
              value: { output: `Alpha result #${seenAlphaInputs.length}` },
            },
          };
        },
      }),
    }));

    let mode: 'alpha-2-rounds' | 'abort-scalar' | 'abort-stream' = 'alpha-2-rounds';
    let turn = 0;
    let activeAbortController: AbortController | undefined;

    const plugins: Partial<Record<UpstreamKind, UpstreamPlugin>> = {
      custom: createStubPlugin('custom', {
        openaiResponses: createResponsesProvider(async (_facts, emit) => {
          turn += 1;
          if (mode === 'abort-scalar') {
            activeAbortController?.abort(new Error('client cancelled scalar'));
            return {
              http: { status: 502, headers: [], body: null, startedAt: performance.now() },
              outcome: {
                kind: 'error',
                error: { source: 'upstream', status: 502, body: { error: { type: 'server_error', message: 'boom' } } },
              },
            };
          }
          if (mode === 'abort-stream') {
            return emit.stream(async function* () {
              activeAbortController?.abort(new Error('client cancelled stream'));
              yield {
                ok: false,
                error: { kind: 'transport', message: 'connection reset', cause: new Error('reset') },
              };
            });
          }
          if (turn === 1) {
            return emit.stream(async function* () {
              const callItem = {
                type: 'function_call' as const,
                id: 'fc_alpha_1',
                call_id: 'call_alpha_1',
                name: 'web_search',
                arguments: JSON.stringify({ search_query: [{ q: 'round one topic' }] }),
                status: 'completed' as const,
              };
              const response: OpenAIResponsesResultEx = {
                id: 'resp_alpha_1',
                object: 'response',
                model: 'gpt-5-alpha-host',
                status: 'completed',
                error: null,
                incomplete_details: null,
                output: [callItem],
                usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
              };
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } } };
              yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...callItem, arguments: '', status: 'in_progress' } } };
              yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: callItem } };
              yield { ok: true, value: { type: 'response.completed', sequence_number: 3, response } };
            });
          }
          if (turn === 2) {
            return emit.stream(async function* () {
              const callItem = {
                type: 'function_call' as const,
                id: 'fc_alpha_2',
                call_id: 'call_alpha_2',
                name: 'web_search',
                arguments: JSON.stringify({ search_query: [{ q: 'round two followup' }] }),
                status: 'completed' as const,
              };
              const response: OpenAIResponsesResultEx = {
                id: 'resp_alpha_2',
                object: 'response',
                model: 'gpt-5-alpha-host',
                status: 'completed',
                error: null,
                incomplete_details: null,
                output: [callItem],
                usage: { input_tokens: 20, output_tokens: 6, total_tokens: 26 },
              };
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } } };
              yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...callItem, arguments: '', status: 'in_progress' } } };
              yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: callItem } };
              yield { ok: true, value: { type: 'response.completed', sequence_number: 3, response } };
            });
          }
          return emit.stream(async function* () {
            for (const event of completedMessageEvents('resp_alpha_3', 'gpt-5-alpha-host', 'Synthesized alpha answer', {
              input_tokens: 30,
              output_tokens: 7,
              total_tokens: 37,
            })) {
              yield { ok: true, value: event };
            }
          });
        }),
      }),
    };

    const body = createOpenAIResponsesBodyPipeline({
      plugins,
      targets: {
        openaiChatCompletions: unusedBody<'openaiChatCompletions'>(),
        anthropicMessages: unusedBody<'anthropicMessages'>(),
        geminiGenerateContent: unusedBody<'geminiGenerateContent'>(),
      },
      subRequests: {
        ...baseSubRequests(),
        alphaSearch: stubAlphaSearch,
      },
    });
    const entry = asEntry(createOpenAIResponsesHttpPipeline({ body }));

    const bg = createStrictWaitUntil();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/responses', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiResponses.panicResponse,
      plugins: plugins as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: bg.waitUntil,
    }));

    // 1. Multi-round alphaSearch receives updated liveInput containing Round 1 outputs on Round 2.
    const alphaRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-alpha-host',
        stream: false,
        tools: [{ type: 'web_search' }],
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Initial alpha question' }] }],
      }),
    });
    expect(alphaRes.status, await alphaRes.clone().text()).toBe(200);
    expect(seenAlphaInputs).toHaveLength(2);
    expect(Array.isArray(seenAlphaInputs[0])).toBe(true);
    expect(Array.isArray(seenAlphaInputs[1])).toBe(true);
    expect((seenAlphaInputs[1] as unknown[]).length).toBeGreaterThan((seenAlphaInputs[0] as unknown[]).length);
    expect(JSON.stringify(seenAlphaInputs[1])).toContain('web_search_call');
    expect(JSON.stringify(seenAlphaInputs[1])).toContain('round one topic');

    // 2. Abort-first returns 499 empty body on scalar outcome error.
    mode = 'abort-scalar';
    activeAbortController = new AbortController();
    const scalarAbortRes = await app.request(new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-alpha-host', stream: false, input: 'abort scalar' }),
      signal: activeAbortController.signal,
    }));
    expect(scalarAbortRes.status).toBe(499);
    expect(await scalarAbortRes.text()).toBe('');

    // 3. Abort-first returns 499 empty body on non-streaming collection stream error.
    mode = 'abort-stream';
    activeAbortController = new AbortController();
    const streamAbortRes = await app.request(new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-alpha-host', stream: false, input: 'abort stream' }),
      signal: activeAbortController.signal,
    }));
    expect(streamAbortRes.status).toBe(499);
    expect(await streamAbortRes.text()).toBe('');

    await bg.drainAndExpectNoErrors();
  });
});

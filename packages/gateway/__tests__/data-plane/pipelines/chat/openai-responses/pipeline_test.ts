import { describe, expect, test } from 'vitest';

import { createAnthropicMessagesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/body.ts';
import { openaiResponsesHttpFacts } from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createGeminiGenerateContentBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/body.ts';
import { createOpenAIChatCompletionsBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import { createOpenAIResponsesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/body.ts';
import { createOpenAIResponsesHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/http.ts';
import { createEncodeOpenAIResponsesHttpStage } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/encode-http.ts';
import {
  createOpenAIResponsesWebSocketEntry,
  createOpenAIResponsesWsSession,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/websocket.ts';
import type {
  GatewaySubRequestEntries,
  LocalWebSearchQueryEntry,
  OpenAIImagesGenerationsOperationEntry,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import type {
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from '../../../../../src/data-plane/pipelines/common/lib/web-search-types.ts';
import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
  type OpenAIResponsesWsSession,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import type { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  defineFacts,
  optional,
  required,
  type ManagedStream,
  type ProducerScope,
  type Result,
} from '@floway-dev/pipeline';
import {
  createAnthropicMessagesUsage,
  toAnthropicMessagesUsageDelta,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  OpenAIImagesGenerationsPayload,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  collectManagedStream,
  createTestHostScope,
  stubUpstreamModel,
} from '@floway-dev/test-utils';
import {
  OPTIONAL_FLAG_IDS,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type FlagDefaults,
  type FlagId,
  type UpstreamKind,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamRequestEntry,
  type UpstreamServices,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const emptyDefaultFlags = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const makeUpstreamRecord = (id: string, sortOrder = 0): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: {},
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
});

const makeAuth = (retentionSeconds = 0): GatewayRequestAuth => ({
  apiKey: {
    id: 'key_resp',
    userId: 1,
    name: 'resp-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: retentionSeconds,
  },
  user: { id: 1, username: 'tester', isAdmin: true },
});

const makeDumpSpy = () => {
  const failedReasons: unknown[] = [];
  const dump = {
    http: { exchanges: [], markComplete: () => undefined },
    setWantsStream: () => undefined,
    requestedModel: () => undefined,
    setTtftMs: () => undefined,
    clientFrame: () => undefined,
    error: () => undefined,
    failed: (reason: unknown) => { failedReasons.push(reason); },
  } as unknown as DumpAccumulator;
  return { dump, failedReasons };
};

const makeResponsesPlugin = (
  handler: (
    facts: UpstreamRequestEntry<'openaiResponses'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiResponses'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'openaiResponses'>();
  return {
    kind: 'custom',
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      openaiResponses: space.compose('fake:custom:openaiResponses', {
        entry: upstreamEntrySlots<'openaiResponses'>(),
        exit: upstreamExitSlots<'openaiResponses'>(),
        stages: [],
        ending: space.defineStage({
          name: 'fake:custom:responses',
          request: { needs: upstreamEntrySlots<'openaiResponses'>() },
          return: {
            provides: {
              http: required<HttpResponseFact | null>(),
              outcome: required<UpstreamOutcome<'openaiResponses'>>(),
              usageModelKey: optional<string>(),
            },
          },
          execute: async (facts, scope) => handler(facts, scope),
        }),
      }),
    },
    getModels: async () => [],
  };
};

const makeAnthropicPlugin = (
  handler: (
    facts: UpstreamRequestEntry<'anthropicMessages'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'anthropicMessages'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'anthropicMessages'>();
  return {
    kind: 'custom',
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      anthropicMessages: space.compose('fake:custom:anthropicMessages', {
        entry: upstreamEntrySlots<'anthropicMessages'>(),
        exit: upstreamExitSlots<'anthropicMessages'>(),
        stages: [],
        ending: space.defineStage({
          name: 'fake:custom:anthropic',
          request: { needs: upstreamEntrySlots<'anthropicMessages'>() },
          return: {
            provides: {
              http: required<HttpResponseFact | null>(),
              outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
              usageModelKey: optional<string>(),
            },
          },
          execute: async (facts, scope) => handler(facts, scope),
        }),
      }),
    },
    getModels: async () => [],
  };
};

const makeResponsesGraph = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
  subRequests: GatewaySubRequestEntries = {} as unknown as GatewaySubRequestEntries,
  options?: { readonly maxHostedToolsBufferBytes?: number },
) => {
  const targets = {
    openaiChatCompletions: () => chatBody,
    openaiResponses: () => responsesBody,
    anthropicMessages: () => anthropicBody,
    geminiGenerateContent: () => geminiBody,
  };
  const chatBody = createOpenAIChatCompletionsBodyPipeline({ plugins, targets });
  const responsesBody = createOpenAIResponsesBodyPipeline({
    plugins,
    targets,
    subRequests,
    ...(options?.maxHostedToolsBufferBytes !== undefined
      ? { maxHostedToolsBufferBytes: options.maxHostedToolsBufferBytes }
      : {}),
  });
  const anthropicBody = createAnthropicMessagesBodyPipeline({ plugins, targets, subRequests });
  const geminiBody = createGeminiGenerateContentBodyPipeline({ plugins, targets });
  const http = createOpenAIResponsesHttpPipeline({ body: () => responsesBody });
  const websocket = createOpenAIResponsesWebSocketEntry({ body: () => responsesBody });
  return { responsesBody, http, websocket };
};

const makeServices = (options: {
  readonly repo: InMemoryRepo;
  readonly plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>;
  readonly auth?: GatewayRequestAuth;
  readonly wsSession?: OpenAIResponsesWsSession;
  readonly dump?: DumpAccumulator;
}): GatewayServices => createGatewayServices({
  auth: options.auth ?? makeAuth(),
  repo: options.repo,
  runtimeLocation: 'TEST',
  plugins: options.plugins,
  serverSecret: '00'.repeat(32),
  ...(options.wsSession !== undefined ? { wsSession: options.wsSession } : {}),
  ...(options.dump !== undefined ? { dump: options.dump } : {}),
});

const seedModel = async (
  repo: InMemoryRepo,
  options: {
    readonly upstreamId?: string;
    readonly sortOrder?: number;
    readonly id?: string;
    readonly endpoints?: Record<string, object>;
    readonly enabledFlags?: readonly FlagId[];
  } = {},
): Promise<void> => {
  const modelId = options.id ?? 'gpt-5';
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord(options.upstreamId ?? 'up_resp', options.sortOrder ?? 0),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: modelId,
          upstreamModelId: modelId,
          kind: 'chat',
          endpoints: options.endpoints ?? { openaiResponses: {} },
          ...(options.enabledFlags !== undefined ? { enabledFlags: [...options.enabledFlags] } : {}),
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const baseResponse = (overrides: Partial<OpenAIResponsesResultEx> = {}): OpenAIResponsesResultEx => ({
  id: 'resp_up_1',
  object: 'response',
  model: 'gpt-5',
  status: 'in_progress',
  output: [],
  error: null,
  incomplete_details: null,
  ...overrides,
});

const makeLocalSearchQueryEntry = (
  handler: (
    request: Omit<WebSearchBackendRequest, 'signal'>,
    services: GatewayServices,
    scope: ProducerScope<GatewayServices>,
  ) => WebSearchBackendResult | Promise<WebSearchBackendResult>,
): LocalWebSearchQueryEntry => {
  const space = defineFacts<
    { readonly request: Omit<WebSearchBackendRequest, 'signal'> },
    { readonly result: WebSearchBackendResult },
    GatewayServices
  >();
  return asEntry(space.compose('test:local-web-search-query', {
    entry: { request: required<Omit<WebSearchBackendRequest, 'signal'>>() },
    exit: { result: required<WebSearchBackendResult>() },
    stages: [],
    ending: space.defineStage({
      name: 'test:local-web-search-query:exec',
      request: { needs: { request: required<Omit<WebSearchBackendRequest, 'signal'>>() } },
      return: { provides: { result: required<WebSearchBackendResult>() } },
      execute: async (facts, scope) => ({ result: await handler(facts.request, scope.services, scope) }),
    }),
  }));
};

const makeImageGenSubRequestEntry = (
  handler: (
    payload: OpenAIImagesGenerationsPayload,
    scope: ProducerScope<GatewayServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiImagesGenerations'>;
  },
): OpenAIImagesGenerationsOperationEntry => {
  const space = defineFacts<
    {
      readonly 'http.headers': HttpHeaders;
      readonly requestedModel: string;
      readonly payload: OpenAIImagesGenerationsPayload;
    },
    {
      readonly http: HttpResponseFact | null;
      readonly outcome: UpstreamOutcome<'openaiImagesGenerations'>;
    },
    GatewayServices
  >({ handles: { response: { outcome: { stream: true } } } });
  return asEntry(space.compose('test:image-gen-sub', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      requestedModel: required<string>(),
      payload: required<OpenAIImagesGenerationsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
    },
    stages: [],
    ending: space.defineStage({
      name: 'test:image-gen-sub:exec',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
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
      execute: async (facts, scope) => handler(facts.payload, scope),
    }),
  }));
};

describe('openaiResponses pipeline', () => {
  test('stateful-session shares HTTP and WebSocket via services.wsSession (warmup + multi-turn snapshot, zero fake ws.* on HTTP)', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo);
    let upstreamCalls = 0;
    let seenInputs: unknown[] = [];
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeResponsesPlugin((facts, scope) => {
        upstreamCalls += 1;
        seenInputs = [...facts.payload.input];
        const msg: OpenAIResponsesOutputItemEx = {
          type: 'message',
          id: 'msg_ws_1',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'hello back', annotations: [] }],
        };
        return {
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
              yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: msg } };
              yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: msg } };
              yield {
                ok: true,
                value: {
                  type: 'response.completed',
                  sequence_number: 3,
                  response: baseResponse({
                    status: 'completed',
                    output: [msg],
                    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
                  }),
                },
              };
            }),
          },
        };
      })],
    ]);

    const { http, websocket } = makeResponsesGraph(plugins);
    // Validate HTTP entry compiles & passes whole-graph reachability with ZERO fake ws.* provides.
    const httpEntry = asEntry(http);
    const wsSession = createOpenAIResponsesWsSession(repo);

    // 1) WebSocket warmup (`generate: false`) commits snapshot without dialing upstream.
    const { host, settle, errors } = createTestHostScope();
    const wsServices = makeServices({ repo, plugins, wsSession });
    const warmupCall = host.run(websocket, {
      'http.headers': [['authorization', 'Bearer secret']],
      'serve.startedAt': 1000,
      requestedModel: 'gpt-5',
      payload: {
        model: 'gpt-5',
        generate: false,
        store: false,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'prewarmed context' }] }],
      },
      delivery: { createdAt: 1 },
      'ws.responseId': 'resp_ws_warmup',
    }, { services: wsServices });
    const warmupAns = await warmupCall;

    expect(upstreamCalls).toBe(0);
    expect(warmupAns.outcome.kind).toBe('stream');
    if (warmupAns.outcome.kind === 'stream') {
      const events = await collectManagedStream(host, warmupAns.outcome.stream);
      expect(events.ok).toBe(true);
      const completed = events.items.find(e => e.type === 'response.completed');
      expect(completed?.type).toBe('response.completed');
      if (completed?.type === 'response.completed') {
        expect(completed.response.id).toBe('resp_ws_warmup');
        expect(completed.response.store).toBe(true);
      }
    }
    host.abort(warmupCall).discard();

    // 2) Follow-up WebSocket turn references `previous_response_id: 'resp_ws_warmup'` from services.wsSession.
    const turn2Call = host.run(websocket, {
      'http.headers': [],
      'serve.startedAt': 2000,
      requestedModel: 'gpt-5',
      payload: {
        model: 'gpt-5',
        previous_response_id: 'resp_ws_warmup',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'follow up' }] }],
      },
      delivery: { createdAt: 2 },
      'ws.responseId': 'resp_ws_turn2',
    }, { services: wsServices });
    const turn2Ans = await turn2Call;
    expect(upstreamCalls).toBe(1);
    expect(seenInputs).toHaveLength(2);
    if (turn2Ans.outcome.kind === 'stream') {
      const events = await collectManagedStream(host, turn2Ans.outcome.stream);
      expect(events.ok).toBe(true);
    }
    host.abort(turn2Call).discard();

    // 3) HTTP entry works cleanly with NO wsSession on services.
    const httpCall = host.run(httpEntry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-5', input: 'hello http' })),
      'serve.startedAt': 3000,
    }, { services: makeServices({ repo, plugins }) });
    const httpAns = await httpCall;
    expect(httpAns.http?.status).toBe(200);
    host.abort(httpCall).discard();

    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('hosted-tools preserves Round 2 billable usage when Round 2 fails mid-stream with Err or aborts', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { enabledFlags: ['openai-responses-web-search-shim'] });
    const { dump } = makeDumpSpy();

    let subRequestSawDump: boolean | undefined;
    const localWebSearchQuery = makeLocalSearchQueryEntry((_request, subServices) => {
      subRequestSawDump = subServices.dump !== undefined;
      return {
        type: 'ok',
        results: [{
          title: 'Result',
          source: 'https://example.com',
          content: [{ type: 'text', text: 'search result snippet' }],
        }],
      };
    });

    // Scenario A: Round 2 observes usage then emits terminal `Err` (consumer stops immediately on Err).
    let roundA = 0;
    const pluginsErr = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeResponsesPlugin((_facts, scope) => {
        roundA += 1;
        if (roundA === 1) {
          const fnCall: OpenAIResponsesOutputItemEx = {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_ws_1',
            name: 'web_search',
            arguments: JSON.stringify({ search_query: [{ q: 'floway' }] }),
            status: 'completed',
          };
          return {
            http: { status: 200, headers: [], body: null, startedAt: 10 },
            outcome: {
              kind: 'stream',
              stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
                yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
                yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...fnCall, arguments: '', status: 'in_progress' } } };
                yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: fnCall } };
                yield {
                  ok: true,
                  value: {
                    type: 'response.completed',
                    sequence_number: 3,
                    response: baseResponse({
                      status: 'completed',
                      output: [fnCall],
                      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                    }),
                  },
                };
              }),
            },
          };
        }
        // Round 2: emits usage on response.in_progress / failed response, then terminal Err.
        return {
          http: { status: 200, headers: [], body: null, startedAt: 20 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield {
                ok: true,
                value: {
                  type: 'response.in_progress',
                  sequence_number: 0,
                  response: baseResponse({
                    usage: { input_tokens: 150, output_tokens: 10, total_tokens: 160 },
                  }),
                },
              };
              yield {
                ok: false,
                error: {
                  kind: 'transport',
                  cause: new Error('round 2 upstream reset'),
                  message: 'round 2 upstream reset',
                },
              };
            }),
          },
        };
      })],
    ]);

    const subRequests = { localWebSearchQuery } as unknown as GatewaySubRequestEntries;
    const entryA = asEntry(makeResponsesGraph(pluginsErr, subRequests).http);
    const hostA = createTestHostScope();
    const callA = hostA.host.run(entryA, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-5',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'search floway',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins: pluginsErr, dump }) });
    const ansA = await callA;

    const collectedA = await collectManagedStream(
      hostA.host,
      ansA.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collectedA.ok).toBe(true);
    expect(subRequestSawDump).toBe(false);
    const usageA = await hostA.host.read(ansA.usage!);
    expect(usageA).toHaveLength(1);
    // Round 1 (100 in / 20 out) + Round 2 (150 in / 10 out) = 250 in / 30 out!
    expect(usageA[0]?.billableUsage).toEqual({
      input: 250,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 30,
    });
    hostA.host.abort(callA).discard();
    hostA.host.close();
    await hostA.settle();
    expect(hostA.errors).toEqual([]);

    // Scenario B: Round 2 observes usage and then consumer aborts mid-stream.
    let roundB = 0;
    const hostB = createTestHostScope();
    const pluginsAbort = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeResponsesPlugin((_facts, scope) => {
        roundB += 1;
        if (roundB === 1) {
          const fnCall: OpenAIResponsesOutputItemEx = {
            type: 'function_call',
            id: 'fc_2',
            call_id: 'call_ws_2',
            name: 'web_search',
            arguments: JSON.stringify({ search_query: [{ q: 'floway abort' }] }),
            status: 'completed',
          };
          return {
            http: { status: 200, headers: [], body: null, startedAt: 10 },
            outcome: {
              kind: 'stream',
              stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
                yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
                yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...fnCall, arguments: '', status: 'in_progress' } } };
                yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: fnCall } };
                yield {
                  ok: true,
                  value: {
                    type: 'response.completed',
                    sequence_number: 3,
                    response: baseResponse({
                      status: 'completed',
                      output: [fnCall],
                      usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 },
                    }),
                  },
                };
              }),
            },
          };
        }
        return {
          http: { status: 200, headers: [], body: null, startedAt: 20 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield {
                ok: true,
                value: {
                  type: 'response.in_progress',
                  sequence_number: 0,
                  response: baseResponse({
                    usage: { input_tokens: 60, output_tokens: 7, total_tokens: 67 },
                  }),
                },
              };
              yield {
                ok: true,
                value: {
                  type: 'response.output_item.added',
                  sequence_number: 1,
                  output_index: 0,
                  item: { type: 'message', id: 'msg_r2', role: 'assistant', status: 'in_progress', content: [] },
                },
              };
              // Trigger abort mid-Round-2 after Round 2 usage was already observed.
              hostB.abort('client disconnected mid-round-2');
            }),
          },
        };
      })],
    ]);

    const entryB = asEntry(makeResponsesGraph(pluginsAbort, subRequests).http);
    const callB = hostB.host.run(entryB, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-5',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'search abort',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins: pluginsAbort }) });
    const ansB = await callB;
    await collectManagedStream(
      hostB.host,
      ansB.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );

    const usageB = await hostB.host.read(ansB.usage!);
    expect(usageB).toHaveLength(1);
    expect(usageB[0]?.billableUsage).toEqual({
      input: 100,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 12,
    });
    hostB.host.abort(callB).discard();
    hostB.host.close();
    await hostB.settle();
    expect(hostB.errors).toEqual([]);
  });

  test('image-generation stops cleanly on .completed and extracts SSE error code/type from terminal Err items', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { enabledFlags: ['openai-responses-image-generation-shim'] });
    const { dump } = makeDumpSpy();

    // Case 1: Image stream emits partial_image + completed, followed by an extra
    // frame guarded by `!streamProducer.signal.aborted`. The shim must break on
    // `.completed` and abort the sub-call BEFORE draining the stream remainder.
    let pulledUnabortedAfterCompleted = false;
    let imageSubSawDump: boolean | undefined;
    const imageGenSuccessEntry = makeImageGenSubRequestEntry((_payload, scope) => {
      imageSubSawDump = scope.services.dump !== undefined;
      return {
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError<HttpStreamError>>(async function* (streamProducer) {
            yield {
              ok: true,
              value: {
                data: {
                  type: 'image_generation.partial_image',
                  partial_image_index: 0,
                  b64_json: 'PARTIAL_B64',
                },
              },
            };
            yield {
              ok: true,
              value: {
                data: {
                  type: 'image_generation.completed',
                  b64_json: 'FINAL_IMAGE_B64',
                  output_format: 'png',
                  size: '1024x1024',
                },
              },
            };
            if (!streamProducer.signal.aborted) {
              pulledUnabortedAfterCompleted = true;
              throw new Error('should never pull un-aborted past .completed');
            }
          }),
        },
      };
    });

    let turn1Count = 0;
    const makeImgResponsesPlugin = () => makeResponsesPlugin((_facts, scope) => {
      turn1Count += 1;
      if (turn1Count % 2 === 1) {
        const fnCall: OpenAIResponsesOutputItemEx = {
          type: 'function_call',
          id: `fc_img_${turn1Count}`,
          call_id: `call_img_${turn1Count}`,
          name: 'image_generation',
          arguments: JSON.stringify({ prompt: 'a sunset' }),
          status: 'completed',
        };
        return {
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
              yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...fnCall, arguments: '', status: 'in_progress' } } };
              yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: fnCall } };
              yield { ok: true, value: { type: 'response.completed', sequence_number: 3, response: baseResponse({ status: 'completed', output: [fnCall] }) } };
            }),
          },
        };
      }
      const msg: OpenAIResponsesOutputItemEx = {
        type: 'message',
        id: `msg_img_${turn1Count}`,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'done', annotations: [] }],
      };
      return {
        http: { status: 200, headers: [], body: null, startedAt: 20 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
            yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: msg } };
            yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: msg } };
            yield { ok: true, value: { type: 'response.completed', sequence_number: 3, response: baseResponse({ status: 'completed', output: [msg] }) } };
          }),
        },
      };
    });

    const plugins1 = new Map<UpstreamKind, UpstreamPlugin>([['custom', makeImgResponsesPlugin()]]);
    const entry1 = asEntry(makeResponsesGraph(plugins1, {
      imageGenerations: imageGenSuccessEntry,
    } as unknown as GatewaySubRequestEntries).http);

    const host1 = createTestHostScope();
    const call1 = host1.host.run(entry1, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-5',
        tools: [{ type: 'image_generation', partial_images: 1 }],
        input: 'draw a sunset',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins: plugins1, dump }) });
    const ans1 = await call1;

    expect(ans1.http?.status).toBe(200);
    expect(pulledUnabortedAfterCompleted).toBe(false);
    expect(imageSubSawDump).toBe(false);
    const body1 = JSON.parse(decoder.decode(ans1.http!.body as Uint8Array)) as OpenAIResponsesResultEx;
    const imgItem1 = body1.output.find(item => item.type === 'image_generation_call');
    expect(imgItem1).toMatchObject({
      type: 'image_generation_call',
      status: 'completed',
      result: 'FINAL_IMAGE_B64',
    });

    host1.host.abort(call1).discard();
    host1.host.close();
    await host1.settle();
    expect(host1.errors).toEqual([]);

    // Case 2: Image stream emits terminal `Err` item with nested error code/type -> parsed into failed image_generation_call.
    const imageGenErrEntry = makeImageGenSubRequestEntry((_payload, scope) => ({
      http: { status: 200, headers: [], body: null, startedAt: 10 },
      outcome: {
        kind: 'stream',
        stream: scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError<HttpStreamError>>(async function* () {
          yield {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error('Upstream OpenAI Images SSE error'),
              event: {
                type: 'error',
                error: {
                  type: 'image_generation_user_error',
                  code: 'moderation_blocked',
                  message: 'Blocked by safety filter.',
                },
              },
            },
          } satisfies Result<OpenAIImagesStreamItem, ProtocolStreamError<HttpStreamError>>;
        }),
      },
    }));

    const plugins2 = new Map<UpstreamKind, UpstreamPlugin>([['custom', makeImgResponsesPlugin()]]);
    const entry2 = asEntry(makeResponsesGraph(plugins2, {
      imageGenerations: imageGenErrEntry,
    } as unknown as GatewaySubRequestEntries).http);

    const host2 = createTestHostScope();
    const call2 = host2.host.run(entry2, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-5',
        tools: [{ type: 'image_generation', partial_images: 1 }],
        input: 'draw blocked image',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins: plugins2 }) });
    const ans2 = await call2;

    expect(ans2.http?.status).toBe(200);
    const body2 = JSON.parse(decoder.decode(ans2.http!.body as Uint8Array)) as OpenAIResponsesResultEx;
    const imgItem2 = body2.output.find(item => item.type === 'image_generation_call');
    expect(imgItem2).toMatchObject({
      type: 'image_generation_call',
      status: 'failed',
      error: {
        type: 'image_generation_user_error',
        code: 'moderation_blocked',
        message: 'Blocked by safety filter.',
      },
    });

    host2.host.abort(call2).discard();
    host2.host.close();
    await host2.settle();
    expect(host2.errors).toEqual([]);
  });

  test('compact-trigger turns empty summarizer anomaly into failover-able 502 error across candidates', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, {
      upstreamId: 'up_1',
      sortOrder: 0,
      enabledFlags: ['openai-responses-compact-shim'],
    });
    await seedModel(repo, {
      upstreamId: 'up_2',
      sortOrder: 1,
      enabledFlags: ['openai-responses-compact-shim'],
    });

    const attemptedUpstreams: string[] = [];
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeResponsesPlugin((facts, scope) => {
        attemptedUpstreams.push(facts.upstream.id);
        if (facts.upstream.id === 'up_1') {
          // Candidate 1 produces empty assistant output on both cache-sharing and fallback turns.
          return {
            http: { status: 200, headers: [], body: null, startedAt: 10 },
            outcome: {
              kind: 'stream',
              stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
                yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
                yield { ok: true, value: { type: 'response.completed', sequence_number: 1, response: baseResponse({ status: 'completed', output: [] }) } };
              }),
            },
          };
        }
        // Candidate 2 succeeds with summary text.
        const msg: OpenAIResponsesOutputItemEx = {
          type: 'message',
          id: 'msg_sum',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Compacted summary from up_2', annotations: [] }],
        };
        return {
          http: { status: 200, headers: [], body: null, startedAt: 20 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
              yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: msg } };
              yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: msg } };
              yield {
                ok: true,
                value: {
                  type: 'response.completed',
                  sequence_number: 3,
                  response: baseResponse({
                    status: 'completed',
                    output: [msg],
                    usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 },
                  }),
                },
              };
            }),
          },
        };
      })],
    ]);

    const entry = asEntry(makeResponsesGraph(plugins).http);
    const { host, settle, errors } = createTestHostScope();
    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-5',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'long history' }] },
          { type: 'compaction_trigger' },
        ],
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins }) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    expect(answer.selectedCandidate?.upstream.id).toBe('up_2');
    // up_1 tried twice (cache-sharing + fallback), failed over to up_2.
    expect(attemptedUpstreams).toEqual(['up_1', 'up_1', 'up_2']);
    const body = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as OpenAIResponsesResultEx;
    expect(body.output.some(item => item.type === 'compaction')).toBe(true);

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('egress normalizes exclusive cached tokens below compute-usage, marks response.incomplete with error as perf error, and encode-http recovers mid-stream panic', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { enabledFlags: ['usage-exclusive-cached-tokens'] });

    // 1) Normalize exclusive cached tokens + incomplete response with non-null error.
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeResponsesPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
            yield {
              ok: true,
              value: {
                type: 'response.incomplete',
                sequence_number: 1,
                response: baseResponse({
                  status: 'incomplete',
                  error: { code: 'rate_limit_exceeded', message: 'stopped early' },
                  incomplete_details: { reason: 'max_output_tokens' },
                  // Exclusive cached tokens: input_tokens (25) excludes cached_tokens (75).
                  usage: {
                    input_tokens: 25,
                    output_tokens: 10,
                    total_tokens: 110,
                    input_tokens_details: { cached_tokens: 75 },
                  },
                }),
              },
            };
          }),
        },
      }))],
    ]);

    const entry = asEntry(makeResponsesGraph(plugins).http);
    const { host, settle, errors } = createTestHostScope();
    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-5', input: 'hi' })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins }) });
    const answer = await call;

    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.billableUsage).toEqual({
      input: 25,
      cacheRead: 75,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 10,
    });

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    const perf = await repo.performance.listAll();
    expect(perf).toHaveLength(1);
    expect(perf[0]?.errorsNoOutput).toBe(1);

    // 2) Streaming encode-http catches mid-stream panic cleanly and calls dump.failed.
    const { dump, failedReasons } = makeDumpSpy();
    const panicPlugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeResponsesPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
            throw new Error('responses mid-stream panic');
          }),
        },
      }))],
    ]);

    const panicEntry = asEntry(makeResponsesGraph(panicPlugins).http);
    const panicHost = createTestHostScope();
    const panicCall = panicHost.host.run(panicEntry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-5', input: 'hi', stream: true })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins: panicPlugins, dump }) });
    const panicAns = await panicCall;

    const collected = await collectManagedStream(
      panicHost.host,
      panicAns.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collected.ok).toBe(true);
    const wire = collected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('responses mid-stream panic');
    expect(wire).toContain('response.failed');
    expect(wire).toContain('[DONE]');
    expect(failedReasons).toHaveLength(1);

    panicHost.host.abort(panicCall).discard();
    panicHost.host.close();
    await panicHost.settle();
  });

  test('encode-http streaming emits response.failed trailer + dump.failed on Ok-frame error, dump.failed on non-policy response.failed, and debug error on premature EOF', async () => {
    const repo = new InMemoryRepo();
    const plugins = new Map<UpstreamKind, UpstreamPlugin>();

    const runEncodeStreaming = async (
      events: readonly OpenAIResponsesStreamEventEx[],
    ) => {
      const { dump, failedReasons } = makeDumpSpy();
      const entry = asEntry(openaiResponsesHttpFacts.compose('test:encode-http-streaming', {
        entry: {
          delivery: required<{ readonly stream: boolean; readonly createdAt: number }>(),
        },
        exit: {
          http: required<HttpResponseFact | null>(),
        },
        stages: [createEncodeOpenAIResponsesHttpStage()],
        ending: openaiResponsesHttpFacts.defineStage({
          name: 'test:encode-http-source',
          request: {
            needs: {
              delivery: required<{ readonly stream: boolean; readonly createdAt: number }>(),
            },
          },
          return: {
            provides: {
              http: required<HttpResponseFact | null>(),
              outcome: required<UpstreamOutcome<'openaiResponses'>>(),
            },
          },
          execute: async (_facts, scope) => ({
            http: { status: 200, headers: [], body: null, startedAt: 10 },
            outcome: {
              kind: 'stream',
              stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
                for (const event of events) {
                  yield { ok: true, value: event };
                }
              }),
            },
          }),
        }),
      }));

      const { host, settle, errors } = createTestHostScope();
      const call = host.run(entry, {
        delivery: { stream: true, createdAt: 1 },
      }, { services: makeServices({ repo, plugins, dump }) });
      const ans = await call;
      const collected = await collectManagedStream(
        host,
        ans.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
      );
      host.abort(call).discard();
      host.close();
      await settle();
      expect(errors).toEqual([]);
      expect(collected.ok).toBe(true);
      return {
        wire: collected.items.map(chunk => decoder.decode(chunk)).join(''),
        failedReasons,
      };
    };

    // 1) Ok-frame `type: 'error'` after `response.created` sets dump.failed and emits synthesized `response.failed` trailer + `[DONE]`.
    const okErrorRun = await runEncodeStreaming([
      { type: 'response.created', sequence_number: 0, response: baseResponse() },
      {
        type: 'error',
        sequence_number: 1,
        code: 'overloaded_error',
        message: 'translated overload',
        param: null,
      },
    ]);
    expect(okErrorRun.failedReasons).toHaveLength(1);
    expect(okErrorRun.wire).toContain('event: error');
    expect(okErrorRun.wire).toContain('translated overload');
    expect(okErrorRun.wire).toContain('event: response.failed');
    expect(okErrorRun.wire).toContain('data: [DONE]');
    expect(okErrorRun.wire.match(/event: error/g)).toHaveLength(1);

    // 2) Premature EOF without any terminal event sets dump.failed and emits debug error frames + response.failed + [DONE].
    const eofRun = await runEncodeStreaming([
      { type: 'response.created', sequence_number: 0, response: baseResponse() },
    ]);
    expect(eofRun.failedReasons).toHaveLength(1);
    expect(eofRun.wire).toContain('event: error');
    expect(eofRun.wire).toContain(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
    expect(eofRun.wire).toContain('event: response.failed');
    expect(eofRun.wire).toContain('data: [DONE]');

    // 3) Non-policy Ok-frame `response.failed` sets dump.failed without duplicating response.failed.
    const nonPolicyFailedRun = await runEncodeStreaming([
      { type: 'response.created', sequence_number: 0, response: baseResponse() },
      {
        type: 'response.failed',
        sequence_number: 1,
        response: baseResponse({
          status: 'failed',
          error: { code: 'server_error', message: 'upstream failed cleanly' },
        }),
      },
    ]);
    expect(nonPolicyFailedRun.failedReasons).toHaveLength(1);
    expect(nonPolicyFailedRun.wire.match(/event: response\.failed/g)).toHaveLength(1);
    expect(nonPolicyFailedRun.wire).toContain('data: [DONE]');
  });

  test('hosted-tools preserves translated Ok-frame error and response.failed in both streaming and non-streaming modes', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, {
      id: 'claude-sonnet-4-5',
      endpoints: { anthropicMessages: {} },
      enabledFlags: ['openai-responses-web-search-shim'],
    });

    const startEvent: AnthropicMessagesStreamEventEx = {
      type: 'message_start',
      message: {
        id: 'msg_hosted_err',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        stop_reason: null,
        stop_details: null,
        stop_sequence: null,
        container: null,
        usage: createAnthropicMessagesUsage(10, 0),
      },
    };

    // Case 1: Translated Ok-frame `type: 'error'` through active hosted-tools (streaming & non-streaming).
    const errorPlugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAnthropicPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: true, value: startEvent };
            yield {
              ok: false,
              error: {
                kind: 'protocol',
                cause: new Error('Anthropic overloaded'),
                eventName: 'error',
                event: {
                  type: 'error',
                  error: {
                    type: 'overloaded_error',
                    message: 'Anthropic overloaded',
                  },
                },
              },
            };
          }),
        },
      }))],
    ]);

    const errorEntry = asEntry(makeResponsesGraph(errorPlugins).http);

    // 1a) Streaming: single translated error event + synthesized response.failed trailer + [DONE], zero missing-terminal error.
    const errStreamDump = makeDumpSpy();
    const errStreamHost = createTestHostScope();
    const errStreamCall = errStreamHost.host.run(errorEntry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'claude-sonnet-4-5',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'hello',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins: errorPlugins, dump: errStreamDump.dump }) });
    const errStreamAns = await errStreamCall;
    const errStreamCollected = await collectManagedStream(
      errStreamHost.host,
      errStreamAns.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(errStreamCollected.ok).toBe(true);
    const errStreamWire = errStreamCollected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(errStreamWire).toContain('Anthropic overloaded');
    expect(errStreamWire).toContain('event: response.failed');
    expect(errStreamWire).toContain('data: [DONE]');
    expect(errStreamWire.match(/event: error/g)).toHaveLength(1);
    expect(errStreamWire).not.toContain('without a terminal event');
    expect(errStreamDump.failedReasons).toHaveLength(1);
    errStreamHost.host.abort(errStreamCall).discard();
    errStreamHost.host.close();
    await errStreamHost.settle();
    expect(errStreamHost.errors).toEqual([]);

    // 1b) Non-streaming: preserves real translated HTTP 503 error body rather than 502 missing-terminal.
    const errJsonDump = makeDumpSpy();
    const errJsonHost = createTestHostScope();
    const errJsonCall = errJsonHost.host.run(errorEntry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'claude-sonnet-4-5',
        stream: false,
        tools: [{ type: 'web_search' }],
        input: 'hello',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins: errorPlugins, dump: errJsonDump.dump }) });
    const errJsonAns = await errJsonCall;
    expect(errJsonAns.http?.status).toBe(503);
    const errJsonText = decoder.decode(errJsonAns.http!.body as Uint8Array);
    expect(errJsonText).toContain('Anthropic overloaded');
    expect(errJsonText).not.toContain('without a terminal event');
    expect(errJsonDump.failedReasons).toHaveLength(1);
    errJsonHost.host.abort(errJsonCall).discard();
    errJsonHost.host.close();
    await errJsonHost.settle();
    expect(errJsonHost.errors).toEqual([]);

    // Case 2: Translated Ok-frame `type: 'response.failed'` (bio_policy refusal) through active hosted-tools (streaming & non-streaming).
    const failedPlugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAnthropicPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: true, value: startEvent };
            yield {
              ok: true,
              value: {
                type: 'message_delta',
                delta: {
                  stop_reason: 'refusal',
                  stop_details: {
                    type: 'refusal',
                    category: 'bio',
                    explanation: 'Blocked by bio policy.',
                  },
                  stop_sequence: null,
                  container: null,
                },
                usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(10, 2)),
              },
            };
            yield { ok: true, value: { type: 'message_stop' } };
          }),
        },
      }))],
    ]);

    const failedEntry = asEntry(makeResponsesGraph(failedPlugins).http);

    // 2a) Streaming: emits synthesized response.failed + [DONE], zero error events, policy refusal does not trip dump.failed.
    const failStreamDump = makeDumpSpy();
    const failStreamHost = createTestHostScope();
    const failStreamCall = failStreamHost.host.run(failedEntry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'claude-sonnet-4-5',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'hello',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins: failedPlugins, dump: failStreamDump.dump }) });
    const failStreamAns = await failStreamCall;
    const failStreamCollected = await collectManagedStream(
      failStreamHost.host,
      failStreamAns.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(failStreamCollected.ok).toBe(true);
    const failStreamWire = failStreamCollected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(failStreamWire).toContain('event: response.failed');
    expect(failStreamWire).toContain('bio_policy');
    expect(failStreamWire).toContain('Blocked by bio policy.');
    expect(failStreamWire).toContain('data: [DONE]');
    expect(failStreamWire).not.toContain('event: error');
    expect(failStreamWire).not.toContain('without a terminal event');
    expect(failStreamDump.failedReasons).toHaveLength(0);
    failStreamHost.host.abort(failStreamCall).discard();
    failStreamHost.host.close();
    await failStreamHost.settle();
    expect(failStreamHost.errors).toEqual([]);

    // 2b) Non-streaming: preserves HTTP 200 failed response resource with bio_policy error rather than 502 missing-terminal.
    const failJsonHost = createTestHostScope();
    const failJsonCall = failJsonHost.host.run(failedEntry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'claude-sonnet-4-5',
        stream: false,
        tools: [{ type: 'web_search' }],
        input: 'hello',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins: failedPlugins }) });
    const failJsonAns = await failJsonCall;
    expect(failJsonAns.http?.status).toBe(200);
    const failJsonBody = JSON.parse(decoder.decode(failJsonAns.http!.body as Uint8Array)) as OpenAIResponsesResultEx;
    expect(failJsonBody.status).toBe('failed');
    expect(failJsonBody.error).toEqual({
      code: 'bio_policy',
      message: 'Blocked by bio policy.',
    });
    failJsonHost.host.abort(failJsonCall).discard();
    failJsonHost.host.close();
    await failJsonHost.settle();
    expect(failJsonHost.errors).toEqual([]);
  });

  test('hosted-tools aborts hanging Round 2 stream promptly on buffer overflow, yields Err first, and settles Round 1 + Round 2 usage', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { enabledFlags: ['openai-responses-web-search-shim'] });

    const localWebSearchQuery = makeLocalSearchQueryEntry(() => ({
      type: 'ok',
      results: [{
        title: 'Result',
        source: 'https://example.com',
        content: [{ type: 'text', text: 'short' }],
      }],
    }));

    let round = 0;
    let round2Aborted = false;
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeResponsesPlugin((_facts, scope) => {
        round += 1;
        if (round === 1) {
          const fnCall: OpenAIResponsesOutputItemEx = {
            type: 'function_call',
            id: 'fc_ovf_1',
            call_id: 'call_ws_ovf_1',
            name: 'web_search',
            arguments: JSON.stringify({ search_query: [{ q: 'overflow test' }] }),
            status: 'completed',
          };
          return {
            http: { status: 200, headers: [], body: null, startedAt: 10 },
            outcome: {
              kind: 'stream',
              stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
                yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
                yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...fnCall, arguments: '', status: 'in_progress' } } };
                yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: fnCall } };
                yield {
                  ok: true,
                  value: {
                    type: 'response.completed',
                    sequence_number: 3,
                    response: baseResponse({
                      status: 'completed',
                      output: [fnCall],
                      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                    }),
                  },
                };
              }),
            },
          };
        }

        // Round 2: emits usage, then an oversized item that overflows maxBufferBytes,
        // then hangs indefinitely until Round 2's AbortSignal fires.
        return {
          http: { status: 200, headers: [], body: null, startedAt: 20 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* (producer) {
              const hugeMsg: OpenAIResponsesOutputItemEx = {
                type: 'message',
                id: 'msg_ovf',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'A'.repeat(2_048), annotations: [] }],
              };
              yield {
                ok: true,
                value: {
                  type: 'response.in_progress',
                  sequence_number: 0,
                  response: baseResponse({
                    usage: { input_tokens: 150, output_tokens: 10, total_tokens: 160 },
                  }),
                },
              };
              yield {
                ok: true,
                value: {
                  type: 'response.output_item.added',
                  sequence_number: 1,
                  output_index: 0,
                  item: { ...hugeMsg, content: [], status: 'in_progress' },
                },
              };
              yield {
                ok: true,
                value: {
                  type: 'response.output_item.done',
                  sequence_number: 2,
                  output_index: 0,
                  item: hugeMsg,
                },
              };
              if (!producer.signal.aborted) {
                await new Promise<void>(resolve => {
                  producer.signal.addEventListener('abort', () => {
                    round2Aborted = true;
                    resolve();
                  }, { once: true });
                });
              } else {
                round2Aborted = true;
              }
            }),
          },
        };
      })],
    ]);

    const subRequests = { localWebSearchQuery } as unknown as GatewaySubRequestEntries;
    const entry = asEntry(makeResponsesGraph(plugins, subRequests, { maxHostedToolsBufferBytes: 1_024 }).http);
    const hostScope = createTestHostScope();
    const call = hostScope.host.run(entry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-5',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'overflow round 2',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins }) });
    const answer = await call;

    const collected = await collectManagedStream(
      hostScope.host,
      answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collected.ok).toBe(true);
    const wire = collected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('buffer exceeded maximum size');

    const usage = await hostScope.host.read(answer.usage!);
    expect(round2Aborted).toBe(true);
    expect(usage).toHaveLength(1);
    expect(usage[0]?.billableUsage).toEqual({
      input: 250,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 30,
    });

    hostScope.host.abort(call).discard();
    hostScope.host.close();
    await hostScope.settle();
    expect(hostScope.errors).toEqual([]);
  });

  test('hosted-tools web_search forwards sibling sub-request panic to waitUntil instead of swallowing it', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { enabledFlags: ['openai-responses-web-search-shim'] });

    const err1 = new Error('web search sub-request 1 panic');
    const err2 = new Error('web search sub-request 2 panic');
    const localWebSearchQuery = makeLocalSearchQueryEntry(async (request, _services, scope) => {
      if (request.query === 'q1') {
        throw err1;
      }
      // Sibling sub-request 2 rejects asynchronously after cleanupAll aborts it.
      if (!scope.signal.aborted) {
        await new Promise<void>(resolve => {
          scope.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      throw err2;
    });

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeResponsesPlugin((_facts, scope) => {
        const fnCall: OpenAIResponsesOutputItemEx = {
          type: 'function_call',
          id: 'fc_ws_sib',
          call_id: 'call_ws_sib',
          name: 'web_search',
          arguments: JSON.stringify({ search_query: [{ q: 'q1' }, { q: 'q2' }] }),
          status: 'completed',
        };
        return {
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: baseResponse() } };
              yield { ok: true, value: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...fnCall, arguments: '', status: 'in_progress' } } };
              yield { ok: true, value: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: fnCall } };
              yield {
                ok: true,
                value: {
                  type: 'response.completed',
                  sequence_number: 3,
                  response: baseResponse({ status: 'completed', output: [fnCall] }),
                },
              };
            }),
          },
        };
      })],
    ]);

    const subRequests = { localWebSearchQuery } as unknown as GatewaySubRequestEntries;
    const entry = asEntry(makeResponsesGraph(plugins, subRequests).http);
    const hostScope = createTestHostScope();
    const call = hostScope.host.run(entry, {
      'http.url': 'https://gateway.local/v1/responses',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-5',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'parallel search',
      })),
      'serve.startedAt': 1000,
    }, { services: makeServices({ repo, plugins }) });
    const answer = await call;

    const collected = await collectManagedStream(
      hostScope.host,
      answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collected.ok).toBe(true);
    const wire = collected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('web search sub-request 1 panic');

    hostScope.host.abort(call).discard();
    hostScope.host.close();
    await hostScope.settle();
    expect(hostScope.errors).toContain(err2);
    expect(hostScope.errors.some(err => err instanceof Error && err.message.includes('has exited'))).toBe(false);
  });
});

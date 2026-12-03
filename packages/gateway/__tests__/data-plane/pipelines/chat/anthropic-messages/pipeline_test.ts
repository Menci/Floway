import { describe, expect, test } from 'vitest';

import { createAnthropicMessagesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/body.ts';
import { createAnthropicMessagesHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/http.ts';
import { createGeminiGenerateContentBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/body.ts';
import { createOpenAIChatCompletionsBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import { createOpenAIResponsesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/body.ts';
import type {
  GatewaySubRequestEntries,
  LocalWebSearchQueryEntry,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import type {
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from '../../../../../src/data-plane/pipelines/common/lib/web-search-types.ts';
import {
  createGatewayServices,
  createLocalWebSearchService,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import type { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  defineFacts,
  optional,
  required,
  type ManagedStream,
  type ProducerScope,
} from '@floway-dev/pipeline';
import {
  createAnthropicMessagesUsage,
  toAnthropicMessagesUsageDelta,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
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

const makeUpstreamRecord = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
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

const testAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_anth',
    userId: 1,
    name: 'anth-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: true },
};

const seedModel = async (
  repo: InMemoryRepo,
  enabledFlags: readonly FlagId[] = [],
): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord('up_anth'),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: 'claude-sonnet-4-5',
          upstreamModelId: 'claude-sonnet-4-5',
          kind: 'chat',
          endpoints: { anthropicMessages: {} },
          enabledFlags: [...enabledFlags],
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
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
          name: 'fake:custom:anth',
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

const makeLocalSearchQueryEntry = (
  handler: (
    request: Omit<WebSearchBackendRequest, 'signal'>,
    services: GatewayServices,
  ) => WebSearchBackendResult,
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
      execute: async (facts, scope) => ({ result: handler(facts.request, scope.services) }),
    }),
  }));
};

const makeAnthropicHttp = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
  subRequests: GatewaySubRequestEntries = {} as unknown as GatewaySubRequestEntries,
) => {
  const targets = {
    openaiChatCompletions: () => chatBody,
    openaiResponses: () => responsesBody,
    anthropicMessages: () => anthropicBody,
    geminiGenerateContent: () => geminiBody,
  };
  const chatBody = createOpenAIChatCompletionsBodyPipeline({ plugins, targets });
  const responsesBody = createOpenAIResponsesBodyPipeline({ plugins, targets, subRequests });
  const anthropicBody = createAnthropicMessagesBodyPipeline({ plugins, targets, subRequests });
  const geminiBody = createGeminiGenerateContentBodyPipeline({ plugins, targets });
  return createAnthropicMessagesHttpPipeline({ body: () => anthropicBody });
};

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

describe('anthropicMessages pipeline', () => {
  test('answers Claude Code 1-token probe locally without dialing upstream', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo);
    let upstreamCalls = 0;
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAnthropicPlugin(() => {
        upstreamCalls += 1;
        throw new Error('upstream should not be dialed for probe');
      })],
    ]);

    const entry = asEntry(makeAnthropicHttp(plugins));
    const { host, settle, errors } = createTestHostScope();
    const services = createGatewayServices({
      auth: testAuth,
      repo,
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: '00'.repeat(32),
    });

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/messages',
      'http.method': 'POST',
      'http.headers': [
        ['content-type', 'application/json'],
        ['user-agent', 'claude-cli/1.0.42'],
      ],
      'http.body': encoder.encode(JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'Hi' }],
      })),
      'serve.startedAt': 100,
    }, { services });
    const answer = await call;

    expect(upstreamCalls).toBe(0);
    expect(answer.http?.status).toBe(200);
    const body = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as {
      type: string;
      model: string;
      stop_reason: string;
    };
    expect(body.type).toBe('message');
    expect(body.model).toBe('claude-sonnet-4-5');
    expect(body.stop_reason).toBe('max_tokens');

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.keyId).toBe('key_anth');
  });

  test('web-search shim calls localWebSearchQuery with isolated sub-request services (omitting parent dump)', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, ['anthropic-messages-web-search-shim']);
    const { dump } = makeDumpSpy();

    let subRequestSawDump: boolean | undefined;
    let queriedText: string | undefined;
    const localWebSearchQuery = makeLocalSearchQueryEntry((request, subServices) => {
      subRequestSawDump = subServices.dump !== undefined;
      queriedText = request.query;
      return {
        type: 'ok',
        results: [{
          title: 'Floway Docs',
          source: 'https://example.com/floway',
          content: [{ type: 'text', text: 'Floway gateway documentation' }],
        }],
      };
    });

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAnthropicPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
            const events: readonly AnthropicMessagesStreamEventEx[] = [
              {
                type: 'message_start',
                message: {
                  id: 'msg_ws',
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
              },
              {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id: 'toolu_ws_1',
                  name: 'web_search',
                  input: {},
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
                delta: { stop_reason: 'tool_use', stop_details: null, stop_sequence: null, container: null },
                usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(10, 8)),
              },
              { type: 'message_stop' },
            ];
            for (const event of events) yield { ok: true, value: event };
          }),
        },
      }))],
    ]);

    const subRequests = { localWebSearchQuery } as unknown as GatewaySubRequestEntries;
    const entry = asEntry(makeAnthropicHttp(plugins, subRequests));
    const { host, settle, errors } = createTestHostScope();
    const services = createGatewayServices({
      auth: testAuth,
      repo,
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: '00'.repeat(32),
      dump,
      localWebSearch: createLocalWebSearchService(async () => ({
        type: 'enabled',
        backend: 'tavily',
        impl: {} as never,
      })),
    });

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/messages',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 128,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: 'search floway' }],
      })),
      'serve.startedAt': 100,
    }, { services });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    expect(queriedText).toBe('floway pipeline');
    expect(subRequestSawDump).toBe(false);
    const body = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as {
      stop_reason: string;
      content: Array<{ type: string }>;
    };
    expect(body.stop_reason).toBe('pause_turn');
    expect(body.content.some(b => b.type === 'server_tool_use')).toBe(true);
    expect(body.content.some(b => b.type === 'web_search_tool_result')).toBe(true);

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('streaming encode-http catches unaborted mid-stream panic with dump.failed and rethrows when aborted', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo);
    const { dump, failedReasons } = makeDumpSpy();

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAnthropicPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield {
              ok: true,
              value: {
                type: 'message_start',
                message: {
                  id: 'msg_panic',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4-5',
                  content: [],
                  stop_reason: null,
                  stop_details: null,
                  stop_sequence: null,
                  container: null,
                  usage: createAnthropicMessagesUsage(5, 0),
                },
              },
            };
            throw new Error('anthropic mid-stream panic');
          }),
        },
      }))],
    ]);

    const entry = asEntry(makeAnthropicHttp(plugins));
    const liveHost = createTestHostScope();
    const services = createGatewayServices({
      auth: testAuth,
      repo,
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: '00'.repeat(32),
      dump,
    });

    const call = liveHost.host.run(entry, {
      'http.url': 'https://gateway.local/v1/messages',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 128,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      })),
      'serve.startedAt': 100,
    }, { services });
    const answer = await call;

    const collected = await collectManagedStream(
      liveHost.host,
      answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collected.ok).toBe(true);
    const wire = collected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('anthropic mid-stream panic');
    expect(failedReasons).toHaveLength(1);

    liveHost.host.abort(call).discard();
    liveHost.host.close();
    await liveHost.settle();
  });
});

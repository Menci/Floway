import { describe, expect, test } from 'vitest';

import { createAnthropicMessagesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/body.ts';
import { createGeminiGenerateContentBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/body.ts';
import { createOpenAIChatCompletionsBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import { createOpenAIChatCompletionsHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/http.ts';
import { createOpenAIResponsesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/body.ts';
import type {
  GatewaySubRequestEntries,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import type { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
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
  decodeOpenAIChatCompletionsStream,
  type OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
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

const unusedSubRequests = {} as unknown as GatewaySubRequestEntries;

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
    id: 'key_chat',
    userId: 1,
    name: 'chat-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: true },
};

const makeChatGraph = (plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>) => {
  const targets = {
    openaiChatCompletions: () => chatBody,
    openaiResponses: () => responsesBody,
    anthropicMessages: () => anthropicBody,
    geminiGenerateContent: () => geminiBody,
  };
  const chatBody = createOpenAIChatCompletionsBodyPipeline({ plugins, targets });
  const responsesBody = createOpenAIResponsesBodyPipeline({ plugins, targets, subRequests: unusedSubRequests });
  const anthropicBody = createAnthropicMessagesBodyPipeline({ plugins, targets, subRequests: unusedSubRequests });
  const geminiBody = createGeminiGenerateContentBodyPipeline({ plugins, targets });
  const http = createOpenAIChatCompletionsHttpPipeline({ body: () => chatBody });
  return { chatBody, http };
};

const makePlugin = (handlers: {
  readonly chat?: (
    facts: UpstreamRequestEntry<'openaiChatCompletions'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiChatCompletions'>;
    readonly usageModelKey?: string;
  };
  readonly anthropic?: (
    facts: UpstreamRequestEntry<'anthropicMessages'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'anthropicMessages'>;
    readonly usageModelKey?: string;
  };
}): UpstreamPlugin => {
  const chatSpace = upstreamOperationFacts<'openaiChatCompletions'>();
  const anthropicSpace = upstreamOperationFacts<'anthropicMessages'>();
  const pipelines: UpstreamPlugin['pipelines'] = {
    ...(handlers.chat !== undefined
      ? {
          openaiChatCompletions: chatSpace.compose('fake:custom:openaiChatCompletions', {
            entry: upstreamEntrySlots<'openaiChatCompletions'>(),
            exit: upstreamExitSlots<'openaiChatCompletions'>(),
            stages: [],
            ending: chatSpace.defineStage({
              name: 'fake:custom:chat',
              request: { needs: upstreamEntrySlots<'openaiChatCompletions'>() },
              return: {
                provides: {
                  http: required<HttpResponseFact | null>(),
                  outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
                  usageModelKey: optional<string>(),
                },
              },
              execute: async (facts, scope) => handlers.chat!(facts, scope),
            }),
          }),
        }
      : {}),
    ...(handlers.anthropic !== undefined
      ? {
          anthropicMessages: anthropicSpace.compose('fake:custom:anthropicMessages', {
            entry: upstreamEntrySlots<'anthropicMessages'>(),
            exit: upstreamExitSlots<'anthropicMessages'>(),
            stages: [],
            ending: anthropicSpace.defineStage({
              name: 'fake:custom:anthropic',
              request: { needs: upstreamEntrySlots<'anthropicMessages'>() },
              return: {
                provides: {
                  http: required<HttpResponseFact | null>(),
                  outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
                  usageModelKey: optional<string>(),
                },
              },
              execute: async (facts, scope) => handlers.anthropic!(facts, scope),
            }),
          }),
        }
      : {}),
  };
  return {
    kind: 'custom',
    defaultFlags: emptyDefaultFlags,
    pipelines,
    getModels: async () => [],
  };
};

const seedModel = async (
  repo: InMemoryRepo,
  options: {
    readonly id: string;
    readonly endpoints: Record<string, object>;
    readonly enabledFlags?: readonly FlagId[];
  },
): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord('up_chat'),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: options.id,
          upstreamModelId: options.id,
          kind: 'chat',
          endpoints: options.endpoints,
          ...(options.enabledFlags !== undefined ? { enabledFlags: [...options.enabledFlags] } : {}),
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const makeServices = (
  repo: InMemoryRepo,
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
  dump?: DumpAccumulator,
): GatewayServices => createGatewayServices({
  auth: testAuth,
  repo,
  runtimeLocation: 'TEST',
  plugins,
  serverSecret: '00'.repeat(32),
  ...(dump !== undefined ? { dump } : {}),
});

describe('openaiChatCompletions pipeline', () => {
  test('normalizes exclusive cached tokens below compute-usage and rewrites DeepSeek deltas without touching usage', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, {
      id: 'deepseek-r1',
      endpoints: { openaiChatCompletions: {} },
      enabledFlags: ['vendor-deepseek', 'usage-exclusive-cached-tokens'],
    });

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        chat: (_facts, scope) => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
              const firstChunk: OpenAIChatCompletionsStreamEvent = {
                id: 'chatcmpl_ds',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'deepseek-r1',
                choices: [{
                  index: 0,
                  delta: { reasoning_content: 'step 1' } as unknown as OpenAIChatCompletionsStreamEvent['choices'][number]['delta'],
                  finish_reason: null,
                }],
              };
              const secondChunk: OpenAIChatCompletionsStreamEvent = {
                id: 'chatcmpl_ds',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'deepseek-r1',
                choices: [{
                  index: 0,
                  delta: { content: 'answer' },
                  finish_reason: 'stop',
                }],
                // Exclusive cached tokens: prompt_tokens (20) excludes prompt_cache_hit_tokens (80).
                usage: {
                  prompt_tokens: 20,
                  completion_tokens: 15,
                  total_tokens: 115,
                  prompt_cache_hit_tokens: 80,
                } as unknown as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>,
              };
              yield { ok: true, value: firstChunk };
              yield { ok: true, value: secondChunk };
            }),
          },
        }),
      })],
    ]);

    const { http } = makeChatGraph(plugins);
    const entry = asEntry(http);
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/chat/completions',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'deepseek-r1',
        messages: [{ role: 'user', content: 'think' }],
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    const body = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as {
      choices: Array<{ message: { content: string; reasoning_content?: string } }>;
      usage: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens: number } };
    };
    expect(body.choices[0]?.message.content).toBe('answer');
    // Normalized to inclusive prompt_tokens = 20 + 80 = 100 before compute-usage and client output.
    expect(body.usage.prompt_tokens).toBe(100);
    expect(body.usage.prompt_tokens_details?.cached_tokens).toBe(80);

    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.billableUsage).toEqual({
      input: 20,
      cacheRead: 80,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 15,
    });

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('allows data: [DONE] stream with finish_reason: null end-to-end through egress and records success', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, {
      id: 'gpt-4o',
      endpoints: { openaiChatCompletions: {} },
    });

    const sseBytes = encoder.encode(
      'data: {"id":"chatcmpl_done","object":"chat.completion.chunk","created":1,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":"complete"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
    );
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        chat: (_facts, scope) => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
              const rawBytes = (async function* () {
                yield { ok: true as const, value: sseBytes };
              })();
              for await (const item of decodeOpenAIChatCompletionsStream<HttpStreamError>(rawBytes, { expectedChoices: 1 })) {
                yield item;
              }
            }),
          },
        }),
      })],
    ]);

    const { http } = makeChatGraph(plugins);
    const entry = asEntry(http);
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/chat/completions',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    const collected = await collectManagedStream(
      host,
      answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collected.ok).toBe(true);
    const wire = collected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('complete');
    expect(wire).toContain('data: [DONE]');
    expect(wire).not.toContain('OpenAI Chat Completions stream ended before all choices finished.');

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    const perf = await repo.performance.listAll();
    expect(perf).toHaveLength(1);
    expect(perf[0]?.errorsNoOutput).toBe(0);
    expect(perf[0]?.ttftSamplesOk).toBe(1);
  });

  test('fails EOF-without-[DONE] stream with finish_reason: null via decodeOpenAIChatCompletionsStream before metering', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, {
      id: 'gpt-4o',
      endpoints: { openaiChatCompletions: {} },
    });

    const sseBytes = encoder.encode(
      'data: {"id":"chatcmpl_trunc","object":"chat.completion.chunk","created":1,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":"half"},"finish_reason":null}]}\n\n',
    );
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        chat: (_facts, scope) => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
              const rawBytes = (async function* () {
                yield { ok: true as const, value: sseBytes };
              })();
              for await (const item of decodeOpenAIChatCompletionsStream<HttpStreamError>(rawBytes, { expectedChoices: 1 })) {
                yield item;
              }
            }),
          },
        }),
      })],
    ]);

    const { http } = makeChatGraph(plugins);
    const entry = asEntry(http);
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/chat/completions',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    const collected = await collectManagedStream(
      host,
      answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collected.ok).toBe(true);
    const wire = collected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('half');
    expect(wire).toContain('OpenAI Chat Completions stream ended before all choices finished.');

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    const perf = await repo.performance.listAll();
    expect(perf).toHaveLength(1);
    expect(perf[0]?.errorsNoOutput).toBe(1);
    expect(perf[0]?.ttftSamplesOk).toBe(0);
  });

  test('validates cyclic cross-protocol chat body graph via asEntry with zero fake targetApi and translates to Anthropic', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, {
      id: 'claude-sonnet-4-5',
      endpoints: { anthropicMessages: {} },
    });

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        anthropic: (_facts, scope) => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              const events: readonly AnthropicMessagesStreamEventEx[] = [
                {
                  type: 'message_start',
                  message: {
                    id: 'msg_xlat',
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
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: { type: 'text', text: '', citations: null },
                },
                {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: 'translated ok' },
                },
                { type: 'content_block_stop', index: 0 },
                {
                  type: 'message_delta',
                  delta: { stop_reason: 'end_turn', stop_details: null, stop_sequence: null, container: null },
                  usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(5, 2)),
                },
                { type: 'message_stop' },
              ];
              for (const event of events) yield { ok: true, value: event };
            }),
          },
        }),
      })],
    ]);

    const { http } = makeChatGraph(plugins);
    const entry = asEntry(http);
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/chat/completions',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi' }],
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    expect(answer.selectedCandidate?.targetApi).toBe('anthropicMessages');
    const body = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(body.choices[0]?.message.content).toBe('translated ok');

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('streaming encode catches unaborted mid-stream panic with dump.failed and rethrows when aborted', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, {
      id: 'gpt-4o',
      endpoints: { openaiChatCompletions: {} },
    });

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

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        chat: (_facts, scope) => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield {
                ok: true,
                value: {
                  id: 'chatcmpl_p',
                  object: 'chat.completion.chunk',
                  created: 1,
                  model: 'gpt-4o',
                  choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
                },
              };
              throw new Error('chat mid-stream panic');
            }),
          },
        }),
      })],
    ]);

    const { http } = makeChatGraph(plugins);
    const entry = asEntry(http);
    const liveHost = createTestHostScope();
    const call = liveHost.host.run(entry, {
      'http.url': 'https://gateway.local/v1/chat/completions',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins, dump) });
    const answer = await call;

    const collected = await collectManagedStream(
      liveHost.host,
      answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collected.ok).toBe(true);
    const wire = collected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('chat mid-stream panic');
    expect(failedReasons).toHaveLength(1);

    liveHost.host.abort(call).discard();
    liveHost.host.close();
    await liveHost.settle();
  });
});

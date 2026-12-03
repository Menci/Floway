import { describe, expect, test } from 'vitest';

import { createAnthropicMessagesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/body.ts';
import { createGeminiGenerateContentBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/body.ts';
import { createGeminiGenerateContentHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/http.ts';
import { parseGeminiModelActionPathname } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/lib/pathname.ts';
import { createOpenAIChatCompletionsBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import { createOpenAIResponsesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/body.ts';
import type { GatewaySubRequestEntries } from '../../../../../src/data-plane/pipelines/common/facts.ts';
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
import type { GeminiGenerateContentResult } from '@floway-dev/protocols/gemini-generate-content';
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
    id: 'key_gemini',
    userId: 1,
    name: 'gemini-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: true },
};

const seedModel = async (
  repo: InMemoryRepo,
  options: { readonly id: string; readonly endpoints: Record<string, object> },
): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord(`up_${options.id}`),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: options.id,
          upstreamModelId: options.id,
          kind: 'chat',
          endpoints: options.endpoints,
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const makePlugin = (handlers: {
  readonly gemini?: (
    facts: UpstreamRequestEntry<'geminiGenerateContent'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'geminiGenerateContent'>;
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
  const geminiSpace = upstreamOperationFacts<'geminiGenerateContent'>();
  const anthropicSpace = upstreamOperationFacts<'anthropicMessages'>();
  const pipelines: UpstreamPlugin['pipelines'] = {
    ...(handlers.gemini !== undefined
      ? {
          geminiGenerateContent: geminiSpace.compose('fake:custom:geminiGenerateContent', {
            entry: upstreamEntrySlots<'geminiGenerateContent'>(),
            exit: upstreamExitSlots<'geminiGenerateContent'>(),
            stages: [],
            ending: geminiSpace.defineStage({
              name: 'fake:custom:gemini',
              request: { needs: upstreamEntrySlots<'geminiGenerateContent'>() },
              return: {
                provides: {
                  http: required<HttpResponseFact | null>(),
                  outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
                  usageModelKey: optional<string>(),
                },
              },
              execute: async (facts, scope) => handlers.gemini!(facts, scope),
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

const makeGeminiHttp = (plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>) => {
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
  return createGeminiGenerateContentHttpPipeline({ body: () => geminiBody });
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

describe('geminiGenerateContent pipeline', () => {
  test('parseGeminiModelActionPathname extracts model id and action', () => {
    expect(parseGeminiModelActionPathname('/v1beta/models/gemini-2.5-pro:streamGenerateContent')).toEqual({
      kind: 'ok',
      model: 'gemini-2.5-pro',
      action: 'streamGenerateContent',
    });
    expect(parseGeminiModelActionPathname('/v1beta/models/gemini-2.5-pro:countTokens')).toEqual({
      kind: 'ok',
      model: 'gemini-2.5-pro',
      action: 'countTokens',
    });
    expect(parseGeminiModelActionPathname('/v1/chat/completions')).toBeNull();
    expect(parseGeminiModelActionPathname('/v1beta/models/gemini-2.5-pro')).toEqual({
      kind: 'invalid',
      raw: 'gemini-2.5-pro',
    });
  });

  test('egress marks terminal completion on finishReason STOP before later abort', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } });

    const testHost = createTestHostScope();
    let releaseAfterStop!: () => void;
    const waitAfterStop = new Promise<void>(resolve => {
      releaseAfterStop = resolve;
    });

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        gemini: (_facts, scope) => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<GeminiGenerateContentResult, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield {
                ok: true,
                value: {
                  candidates: [{
                    index: 0,
                    content: { role: 'model', parts: [{ text: 'done!' }] },
                    finishReason: 'STOP',
                  }],
                  usageMetadata: {
                    promptTokenCount: 12,
                    candidatesTokenCount: 5,
                    totalTokenCount: 17,
                  },
                },
              };
              // Flush the 1-event affinity lookahead buffer with a metadata-only
              // chunk so the client observes `finishReason: 'STOP'` while the
              // upstream stays open waiting for a later abort.
              yield {
                ok: true,
                value: {
                  usageMetadata: {
                    promptTokenCount: 12,
                    candidatesTokenCount: 5,
                    totalTokenCount: 17,
                  },
                },
              };
              await waitAfterStop;
            }),
          },
        }),
      })],
    ]);

    const entry = asEntry(makeGeminiHttp(plugins));
    const call = testHost.host.run(entry, {
      'http.url': 'https://gateway.local/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    const cursor = testHost.host.read(answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
    let wire = '';
    for await (const item of cursor) {
      if (item.ok) {
        wire += decoder.decode(item.value);
        if (wire.includes('done!')) {
          // Client aborts AFTER receiving the terminal finishReason chunk.
          testHost.abort('client closed after final chunk');
          releaseAfterStop();
          cursor.discard();
          break;
        }
      }
    }
    expect(wire).toContain('done!');

    const usageEntries = await testHost.host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.billableUsage).toEqual({
      input: 12,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 5,
    });

    testHost.host.abort(call).discard();
    testHost.host.close();
    await testHost.settle();
    expect(testHost.errors).toEqual([]);

    // Terminal finishReason marked completion before later abort -> recorded as success!
    const perf = await repo.performance.listAll();
    expect(perf).toHaveLength(1);
    expect(perf[0]?.requests).toBe(1);
    expect(perf[0]?.ttftSamplesOk).toBe(1);
    expect(perf[0]?.errorsWithOutput).toBe(0);
    expect(perf[0]?.errorsNoOutput).toBe(0);
  });

  test('suppresses thought parts on translated route when includeThoughts is false and catches mid-stream panic in SSE', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { id: 'claude-sonnet-4-5', endpoints: { anthropicMessages: {} } });
    await seedModel(repo, { id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } });

    // 1) Translated route (Gemini -> Anthropic) suppresses thought parts when includeThoughts is false.
    const xlatPlugins = new Map<UpstreamKind, UpstreamPlugin>([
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
                    id: 'msg_think',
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
                  content_block: { type: 'thinking', thinking: '', signature: '' },
                },
                {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'thinking_delta', thinking: 'secret thought' },
                },
                { type: 'content_block_stop', index: 0 },
                {
                  type: 'content_block_start',
                  index: 1,
                  content_block: { type: 'text', text: '', citations: null },
                },
                {
                  type: 'content_block_delta',
                  index: 1,
                  delta: { type: 'text_delta', text: 'visible answer' },
                },
                { type: 'content_block_stop', index: 1 },
                {
                  type: 'message_delta',
                  delta: { stop_reason: 'end_turn', stop_details: null, stop_sequence: null, container: null },
                  usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(5, 3)),
                },
                { type: 'message_stop' },
              ];
              for (const event of events) yield { ok: true, value: event };
            }),
          },
        }),
      })],
    ]);

    const entry = asEntry(makeGeminiHttp(xlatPlugins));
    const { host, settle, errors } = createTestHostScope();
    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1beta/models/claude-sonnet-4-5:generateContent',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { thinkingConfig: { includeThoughts: false } },
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, xlatPlugins) });
    const answer = await call;

    const json = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as GeminiGenerateContentResult;
    const parts = json.candidates?.[0]?.content?.parts ?? [];
    expect(parts.some(part => 'thought' in part && part.thought === true && 'text' in part && part.text === 'secret thought')).toBe(false);
    expect(parts.some(part => 'text' in part && part.text === 'visible answer')).toBe(true);

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    // 2) Streaming mid-stream panic emits Gemini SSE error frame and notifies dump.failed.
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

    const panicPlugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        gemini: (_facts, scope) => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<GeminiGenerateContentResult, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield {
                ok: true,
                value: {
                  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi' }] } }],
                },
              };
              throw new Error('gemini mid-stream boom');
            }),
          },
        }),
      })],
    ]);

    const panicEntry = asEntry(makeGeminiHttp(panicPlugins));
    const panicHost = createTestHostScope();
    const panicCall = panicHost.host.run(panicEntry, {
      'http.url': 'https://gateway.local/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, panicPlugins, dump) });
    const panicAnswer = await panicCall;

    const panicCollected = await collectManagedStream(
      panicHost.host,
      panicAnswer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(panicCollected.ok).toBe(true);
    expect(panicCollected.items.map(c => decoder.decode(c)).join('')).toContain('gemini mid-stream boom');
    expect(failedReasons).toHaveLength(1);

    panicHost.host.abort(panicCall).discard();
    panicHost.host.close();
    await panicHost.settle();
  });

  test('egress requires all observed candidates to finish before marking multi-candidate stream complete', async () => {
    const runMultiCandidateCase = async (candidate1Finished: boolean) => {
      const repo = new InMemoryRepo();
      await seedModel(repo, { id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } });

      let markCompleteCalls = 0;
      const dump = {
        http: {
          exchanges: [{}],
          markComplete: () => { markCompleteCalls += 1; },
        },
        setWantsStream: () => undefined,
        requestedModel: () => undefined,
        setTtftMs: () => undefined,
        clientFrame: () => undefined,
        error: () => undefined,
        failed: () => undefined,
      } as unknown as DumpAccumulator;

      const testHost = createTestHostScope();
      let releaseAfterEvents!: () => void;
      const waitAfterEvents = new Promise<void>(resolve => {
        releaseAfterEvents = resolve;
      });

      const plugins = new Map<UpstreamKind, UpstreamPlugin>([
        ['custom', makePlugin({
          gemini: (_facts, scope) => {
            // Simulate an upstream HTTP exchange recorded during dispatch.
            dump.http.exchanges.push({} as never);
            return {
              http: { status: 200, headers: [], body: null, startedAt: 10 },
              outcome: {
                kind: 'stream',
                stream: scope.createStream<GeminiGenerateContentResult, ProtocolStreamError<HttpStreamError>>(async function* () {
                  yield {
                    ok: true,
                    value: {
                      candidates: [
                        {
                          index: 0,
                          content: { role: 'model', parts: [{ text: 'cand-0-done' }] },
                          finishReason: 'STOP',
                        },
                        {
                          index: 1,
                          content: { role: 'model', parts: [{ text: 'cand-1-partial' }] },
                          ...(candidate1Finished ? { finishReason: 'STOP' } : {}),
                        },
                      ],
                      usageMetadata: {
                        promptTokenCount: 10,
                        candidatesTokenCount: 6,
                        totalTokenCount: 16,
                      },
                    },
                  };
                  // Flush lookahead buffer so client observes both candidates before aborting.
                  yield {
                    ok: true,
                    value: {
                      usageMetadata: {
                        promptTokenCount: 10,
                        candidatesTokenCount: 6,
                        totalTokenCount: 16,
                      },
                    },
                  };
                  await waitAfterEvents;
                }),
              },
            };
          },
        })],
      ]);

      const entry = asEntry(makeGeminiHttp(plugins));
      const call = testHost.host.run(entry, {
        'http.url': 'https://gateway.local/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': encoder.encode(JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          generationConfig: { candidateCount: 2 },
        })),
        'serve.startedAt': 100,
      }, { services: makeServices(repo, plugins, dump) });
      const answer = await call;

      const cursor = testHost.host.read(answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
      let wire = '';
      for await (const item of cursor) {
        if (item.ok) {
          wire += decoder.decode(item.value);
          if (wire.includes('cand-1-partial')) {
            testHost.abort('client disconnected');
            releaseAfterEvents();
            cursor.discard();
            break;
          }
        }
      }

      testHost.host.abort(call).discard();
      testHost.host.close();
      await testHost.settle();
      expect(testHost.errors).toEqual([]);

      const perf = await repo.performance.listAll();
      return {
        ttftSamplesOk: perf[0]?.ttftSamplesOk ?? 0,
        markCompleteCalls,
      };
    };

    // Candidate 0 finished STOP while candidate 1 is still streaming -> NOT complete.
    const partial = await runMultiCandidateCase(false);
    expect(partial.ttftSamplesOk).toBe(0);
    expect(partial.markCompleteCalls).toBe(0);

    // Both candidate 0 and candidate 1 emitted finishReason STOP -> complete!
    const complete = await runMultiCandidateCase(true);
    expect(complete.ttftSamplesOk).toBe(1);
    expect(complete.markCompleteCalls).toBeGreaterThan(0);
  });

  test('does not eagerly latch HttpCapture markComplete on chunk 1 when chunk 2 opens an unfinished candidate before a transport error', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { id: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } });

    const testHost = createTestHostScope();
    let markCompleteCalls = 0;
    let markCompleteAfterChunk1 = -1;
    const dump = {
      http: {
        exchanges: [] as unknown[],
        markComplete: () => {
          markCompleteCalls += 1;
        },
      },
      setWantsStream: () => undefined,
      requestedModel: () => undefined,
      setTtftMs: () => undefined,
      clientFrame: () => undefined,
      error: () => undefined,
      failed: () => undefined,
    } as unknown as DumpAccumulator;

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        gemini: (_facts, scope) => {
          dump.http.exchanges.push({} as never);
          return {
            http: { status: 200, headers: [], body: null, startedAt: 10 },
            outcome: {
              kind: 'stream',
              stream: scope.createStream<GeminiGenerateContentResult, ProtocolStreamError<HttpStreamError>>(async function* () {
                yield {
                  ok: true,
                  value: {
                    candidates: [{
                      index: 0,
                      content: { role: 'model', parts: [{ text: 'cand-0-done' }] },
                      finishReason: 'STOP',
                    }],
                    usageMetadata: {
                      promptTokenCount: 10,
                      candidatesTokenCount: 4,
                      totalTokenCount: 14,
                    },
                  },
                };
                yield {
                  ok: true,
                  value: {
                    candidates: [{
                      index: 1,
                      content: { role: 'model', parts: [{ text: 'cand-1-partial' }] },
                    }],
                  },
                };
                markCompleteAfterChunk1 = markCompleteCalls;
                yield {
                  ok: false,
                  error: {
                    kind: 'transport',
                    message: 'TCP RST',
                    cause: new Error('ECONNRESET'),
                  },
                };
              }),
            },
          };
        },
      })],
    ]);

    const entry = asEntry(makeGeminiHttp(plugins));
    const call = testHost.host.run(entry, {
      'http.url': 'https://gateway.local/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { candidateCount: 2 },
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins, dump) });
    const answer = await call;

    const cursor = testHost.host.read(answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
    for await (const _item of cursor) {
      // Consume until stream ends on transport error.
    }

    testHost.host.abort(call).discard();
    testHost.host.close();
    await testHost.settle();
    expect(testHost.errors).toEqual([]);

    expect(markCompleteAfterChunk1).toBe(0);
    expect(markCompleteCalls).toBe(0);

    const perf = await repo.performance.listAll();
    expect(perf).toHaveLength(1);
    expect(perf[0]?.ttftSamplesOk).toBe(0);
    expect(perf[0]?.errorsWithOutput).toBe(1);
  });
});

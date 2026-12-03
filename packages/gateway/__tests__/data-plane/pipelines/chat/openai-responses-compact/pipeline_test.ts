import { describe, expect, test } from 'vitest';

import { createAnthropicMessagesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/body.ts';
import { createGeminiGenerateContentBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/body.ts';
import { createOpenAIChatCompletionsBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import { createOpenAIResponsesBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses/body.ts';
import { createOpenAIResponsesCompactHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/http.ts';
import type { GatewaySubRequestEntries } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  optional,
  required,
  type ProducerScope,
} from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { createTestHostScope, stubUpstreamModel } from '@floway-dev/test-utils';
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

const testAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_compact',
    userId: 1,
    name: 'compact-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: true },
};

const baseResponse = (overrides: Partial<OpenAIResponsesResultEx> = {}): OpenAIResponsesResultEx => ({
  id: 'resp_up_cmp',
  object: 'response',
  model: 'gpt-5',
  status: 'in_progress',
  output: [],
  error: null,
  incomplete_details: null,
  ...overrides,
});

const makeCompactGraph = (plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>) => {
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
  return createOpenAIResponsesCompactHttpPipeline({ plugins, generate: () => responsesBody });
};

const makeServices = (
  repo: InMemoryRepo,
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): GatewayServices => createGatewayServices({
  auth: testAuth,
  repo,
  runtimeLocation: 'TEST',
  plugins,
  serverSecret: '00'.repeat(32),
});

const makePlugin = (handlers: {
  readonly compact?: (
    facts: UpstreamRequestEntry<'openaiResponsesCompact'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiResponsesCompact'>;
    readonly usageModelKey?: string;
  };
  readonly responses?: (
    facts: UpstreamRequestEntry<'openaiResponses'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiResponses'>;
    readonly usageModelKey?: string;
  };
}): UpstreamPlugin => {
  const compactSpace = upstreamOperationFacts<'openaiResponsesCompact'>();
  const responsesSpace = upstreamOperationFacts<'openaiResponses'>();
  const pipelines: UpstreamPlugin['pipelines'] = {
    ...(handlers.compact !== undefined
      ? {
          openaiResponsesCompact: compactSpace.compose('fake:custom:compact', {
            entry: upstreamEntrySlots<'openaiResponsesCompact'>(),
            exit: upstreamExitSlots<'openaiResponsesCompact'>(),
            stages: [],
            ending: compactSpace.defineStage({
              name: 'fake:custom:compact:exec',
              request: { needs: upstreamEntrySlots<'openaiResponsesCompact'>() },
              return: {
                provides: {
                  http: required<HttpResponseFact | null>(),
                  outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
                  usageModelKey: optional<string>(),
                },
              },
              execute: async (facts, scope) => handlers.compact!(facts, scope),
            }),
          }),
        }
      : {}),
    ...(handlers.responses !== undefined
      ? {
          openaiResponses: responsesSpace.compose('fake:custom:responses', {
            entry: upstreamEntrySlots<'openaiResponses'>(),
            exit: upstreamExitSlots<'openaiResponses'>(),
            stages: [],
            ending: responsesSpace.defineStage({
              name: 'fake:custom:responses:exec',
              request: { needs: upstreamEntrySlots<'openaiResponses'>() },
              return: {
                provides: {
                  http: required<HttpResponseFact | null>(),
                  outcome: required<UpstreamOutcome<'openaiResponses'>>(),
                  usageModelKey: optional<string>(),
                },
              },
              execute: async (facts, scope) => handlers.responses!(facts, scope),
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
    readonly upstreamId?: string;
    readonly sortOrder?: number;
    readonly enabledFlags?: readonly FlagId[];
  } = {},
): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord(options.upstreamId ?? 'up_cmp', options.sortOrder ?? 0),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: 'gpt-5',
          upstreamModelId: 'gpt-5',
          kind: 'chat',
          endpoints: { openaiResponses: {} },
          ...(options.enabledFlags !== undefined ? { enabledFlags: [...options.enabledFlags] } : {}),
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

describe('openaiResponsesCompact pipeline', () => {
  test('native compact normalizes exclusive cached tokens below shared compute-usage stage', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { enabledFlags: ['usage-exclusive-cached-tokens'] });

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        compact: () => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'result',
            value: {
              id: 'resp_cmp_native',
              object: 'response.compaction',
              output: [
                { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque-native-blob' },
              ],
              // Exclusive cached tokens: input_tokens (40) excludes cached_tokens (60).
              usage: {
                input_tokens: 40,
                output_tokens: 12,
                total_tokens: 112,
                input_tokens_details: { cached_tokens: 60 },
              },
            } as OpenAIResponsesCompactionResultEx,
          },
        }),
      })],
    ]);

    const entry = asEntry(makeCompactGraph(plugins));
    const { host, settle, errors } = createTestHostScope();
    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/responses/compact',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-5', input: 'compact me' })),
      'serve.startedAt': 5000,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    const body = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as {
      object: string;
      created_at: number;
      usage: { input_tokens: number; output_tokens: number };
    };
    expect(body.object).toBe('response.compaction');
    expect(body.created_at).toBe(5);
    expect(body.usage.input_tokens).toBe(100);

    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.billableUsage).toEqual({
      input: 40,
      cacheRead: 60,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 12,
    });

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('compact shim converts empty-output upstream anomaly into failover-able 502 and fails over cleanly', async () => {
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

    const attempted: string[] = [];
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        responses: (facts, scope) => {
          attempted.push(facts.upstream.id);
          if (facts.upstream.id === 'up_1') {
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
          const msg: OpenAIResponsesOutputItemEx = {
            type: 'message',
            id: 'msg_cmp_2',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Summary from candidate 2', annotations: [] }],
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
                      usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 },
                    }),
                  },
                };
              }),
            },
          };
        },
      })],
    ]);

    const entry = asEntry(makeCompactGraph(plugins));
    const { host, settle, errors } = createTestHostScope();
    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/responses/compact',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-5', input: 'summarize history' })),
      'serve.startedAt': 5000,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    expect(answer.selectedCandidate?.upstream.id).toBe('up_2');
    expect(attempted).toEqual(['up_1', 'up_1', 'up_2']);
    const body = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as OpenAIResponsesCompactionResultEx;
    expect(body.object).toBe('response.compaction');
    expect(body.output.some(item => item.type === 'compaction')).toBe(true);

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('compact decrypt replays native compaction item into portable shim payload and combines usage', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo, { enabledFlags: ['openai-responses-compact-decrypt'] });

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makePlugin({
        compact: () => ({
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: {
            kind: 'result',
            value: {
              id: 'resp_cmp_dec',
              object: 'response.compaction',
              output: [
                { type: 'compaction', id: 'cmp_enc', encrypted_content: 'native-encrypted-data' },
              ],
              usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
            } as OpenAIResponsesCompactionResultEx,
          },
        }),
        responses: (_facts, scope) => {
          const msg: OpenAIResponsesOutputItemEx = {
            type: 'message',
            id: 'msg_replay',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Decrypted plaintext summary', annotations: [] }],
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
                      usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
                    }),
                  },
                };
              }),
            },
          };
        },
      })],
    ]);

    const entry = asEntry(makeCompactGraph(plugins));
    const { host, settle, errors } = createTestHostScope();
    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/responses/compact',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-5', input: 'decrypt me' })),
      'serve.startedAt': 5000,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    const body = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as OpenAIResponsesCompactionResultEx;
    const compItem = body.output.find(item => item.type === 'compaction') as { type: string; encrypted_content?: string } | undefined;
    expect(compItem?.type).toBe('compaction');
    expect(compItem?.encrypted_content).not.toBe('native-encrypted-data');
    expect(body.usage?.input_tokens).toBe(65);
    expect(body.usage?.output_tokens).toBe(15);

    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.billableUsage).toEqual({
      input: 65,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 15,
    });

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });
});

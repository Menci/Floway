import { describe, expect, test } from 'vitest';

import { createOpenAICompletionsHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-completions/http.ts';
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
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { OpenAICompletionsStreamEvent } from '@floway-dev/protocols/openai-completions';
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
    id: 'key_completions',
    userId: 1,
    name: 'completions-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: true },
};

const seedModel = async (repo: InMemoryRepo): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord('up_cmpl'),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: 'gpt-3.5-turbo-instruct',
          upstreamModelId: 'gpt-3.5-turbo-instruct',
          kind: 'chat',
          endpoints: { openaiCompletions: {} },
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const makeCompletionsPlugin = (
  handler: (
    facts: UpstreamRequestEntry<'openaiCompletions'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiCompletions'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'openaiCompletions'>();
  const stage = space.defineStage({
    name: 'fake:custom:completions',
    request: { needs: upstreamEntrySlots<'openaiCompletions'>() },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: async (facts, scope) => handler(facts, scope),
  });
  return {
    kind: 'custom',
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      openaiCompletions: space.compose('fake:custom:openaiCompletions', {
        entry: upstreamEntrySlots<'openaiCompletions'>(),
        exit: upstreamExitSlots<'openaiCompletions'>(),
        stages: [],
        ending: stage,
      }),
    },
    getModels: async () => [],
  };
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

describe('openaiCompletions pipeline', () => {
  test('collects non-streaming JSON response and records usage via shared compute-usage stage', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo);
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeCompletionsPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        usageModelKey: 'gpt-3.5-billed',
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAICompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield {
              ok: true,
              value: {
                id: 'cmpl_1',
                object: 'text_completion',
                created: 1,
                model: 'gpt-3.5-turbo-instruct',
                choices: [{ index: 0, text: 'hello ', finish_reason: null }],
              },
            };
            yield {
              ok: true,
              value: {
                id: 'cmpl_1',
                object: 'text_completion',
                created: 1,
                model: 'gpt-3.5-turbo-instruct',
                choices: [{ index: 0, text: 'world', finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
              },
            };
          }),
        },
      }))],
    ]);

    const entry = asEntry(createOpenAICompletionsHttpPipeline({ plugins }));
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/completions',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'hi' })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    const body = JSON.parse(decoder.decode(answer.http!.body as Uint8Array)) as {
      choices: Array<{ text: string; finish_reason: string }>;
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(body.choices[0]?.text).toBe('hello world');
    expect(body.choices[0]?.finish_reason).toBe('stop');

    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.modelIdentity.modelKey).toBe('gpt-3.5-billed');
    expect(usageEntries[0]?.billableUsage).toEqual({
      input: 10,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 4,
    });

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('streaming encode catches unaborted mid-stream panic with dump.failed and rethrows when aborted', async () => {
    const repo = new InMemoryRepo();
    await seedModel(repo);

    // 1) Unaborted mid-stream panic emits SSE error frame and notifies dump.failed.
    const { dump, failedReasons } = makeDumpSpy();
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeCompletionsPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAICompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield {
              ok: true,
              value: {
                id: 'cmpl_2',
                object: 'text_completion',
                created: 1,
                model: 'gpt-3.5-turbo-instruct',
                choices: [{ index: 0, text: 'part', finish_reason: null }],
              },
            };
            throw new Error('completions mid-stream boom');
          }),
        },
      }))],
    ]);

    const entry = asEntry(createOpenAICompletionsHttpPipeline({ plugins }));
    const liveHost = createTestHostScope();
    const call = liveHost.host.run(entry, {
      'http.url': 'https://gateway.local/v1/completions',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'hi', stream: true })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins, dump) });
    const answer = await call;

    const collected = await collectManagedStream(
      liveHost.host,
      answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collected.ok).toBe(true);
    const wire = collected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('part');
    expect(wire).toContain('completions mid-stream boom');
    expect(failedReasons).toHaveLength(1);

    liveHost.host.abort(call).discard();
    liveHost.host.close();
    await liveHost.settle();

    // 2) Aborted mid-stream panic does NOT render a panic frame and preserves original error.
    const abortHost = createTestHostScope();
    const abortPlugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeCompletionsPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAICompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield {
              ok: true,
              value: {
                id: 'cmpl_3',
                object: 'text_completion',
                created: 1,
                model: 'gpt-3.5-turbo-instruct',
                choices: [{ index: 0, text: 'part', finish_reason: null }],
              },
            };
            abortHost.abort('client disconnected');
            throw new Error('completions post-abort panic');
          }),
        },
      }))],
    ]);

    const abortEntry = asEntry(createOpenAICompletionsHttpPipeline({ plugins: abortPlugins }));
    const abortCall = abortHost.host.run(abortEntry, {
      'http.url': 'https://gateway.local/v1/completions',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'hi', stream: true })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, abortPlugins) });
    const abortAnswer = await abortCall;

    const abortCollected = await collectManagedStream(
      abortHost.host,
      abortAnswer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(abortCollected.items.map(chunk => decoder.decode(chunk)).join('')).not.toContain('completions post-abort panic');

    abortHost.host.abort(abortCall).discard();
    abortHost.host.close();
    await abortHost.settle();
    expect(abortHost.errors.some(err => err instanceof Error && err.message === 'completions post-abort panic')).toBe(true);
  });
});

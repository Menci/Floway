import { describe, expect, test } from 'vitest';

import type { ModelCandidate } from '../../../../../src/data-plane/models/resolution.ts';
import {
  gatewayOperationFacts,
  type UsageEntry,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import {
  createComputeUsageStage,
  type ComputeUsageStageOptions,
} from '../../../../../src/data-plane/pipelines/common/stages/compute-usage.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  createHostScope,
  optional,
  required,
  type Deferred,
  type ProducerScope,
  type Result,
} from '@floway-dev/pipeline';
import type { BillableUsage, ProtocolStreamError } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

const billable = (input: number, output: number): BillableUsage => ({
  input,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  output,
});

const testAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_usage_test',
    userId: 1,
    name: 'usage-test',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: {
    id: 1,
    username: 'tester',
    isAdmin: false,
  },
};

const makeServices = (): GatewayServices => createGatewayServices({
  auth: testAuth,
  repo: new InMemoryRepo(),
  runtimeLocation: 'TEST',
  plugins: new Map(),
  serverSecret: '00'.repeat(32),
});

const makeCandidate = (overrides?: {
  readonly upstreamId?: string;
  readonly modelId?: string;
  readonly upstreamModelId?: string;
}): ModelCandidate => ({
  upstream: stubUpstreamSnapshot({
    id: overrides?.upstreamId ?? 'up_1',
    name: 'Primary',
    kind: 'custom',
  }),
  model: stubUpstreamModel({
    id: overrides?.modelId ?? 'gpt-5',
    upstreamModelId: overrides?.upstreamModelId ?? 'gpt-5-wire',
  }),
});

const runChatUsagePipeline = async (
  stageOptions: ComputeUsageStageOptions<'openaiChatCompletions'>,
  terminal: (
    scope: ProducerScope<GatewayServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiChatCompletions'>;
    readonly usageModelKey?: string;
  },
  candidate = makeCandidate(),
) => {
  const space = gatewayOperationFacts<'openaiChatCompletions'>();
  const ending = space.defineStage({
    name: 'test-upstream',
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: async (_facts, scope) => terminal(scope),
  });

  const entry = asEntry(space.compose('test:compute-usage', {
    entry: {
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [createComputeUsageStage<'openaiChatCompletions'>(stageOptions)],
    ending,
  }));

  const controller = new AbortController();
  const waitUntilTasks: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: controller.signal,
    waitUntil: task => { waitUntilTasks.push(task); },
  });

  const payload: UpstreamPayload<'openaiChatCompletions'> = {
    model: 'gpt-5',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  };

  const call = host.run(entry, { candidate, payload }, { services: makeServices() });
  const result = await call;
  return {
    host,
    call,
    controller,
    waitUntilTasks,
    result,
  };
};

describe('createComputeUsageStage', () => {
  test('returns empty entries for error outcomes', async () => {
    const { host, call, result } = await runChatUsagePipeline({}, () => ({
      http: { status: 500, headers: [], body: null, startedAt: 10 },
      outcome: { kind: 'error', error: { source: 'upstream', status: 500, body: 'boom' } },
    }));

    expect(await host.read(result.usage)).toEqual([]);
    host.discard(call);
    host.close();
  });

  test('extracts scalar usage and applies usageModelKey override', async () => {
    const space = gatewayOperationFacts<'openaiEmbeddings'>();
    const ending = space.defineStage({
      name: 'embeddings-upstream',
      request: {
        needs: {
          candidate: required<ModelCandidate>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          usageModelKey: optional<string>(),
        },
      },
      execute: async () => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: { kind: 'result', value: { usage: { prompt_tokens: 42 } } },
        usageModelKey: 'text-embedding-3-large-billed',
      }),
    });

    const entry = asEntry(space.compose('test:embeddings-usage', {
      entry: {
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [createComputeUsageStage<'openaiEmbeddings'>({
        extractFromResult: value => ({
          billableUsage: billable(Number((value.usage as { prompt_tokens: number }).prompt_tokens), 0),
        }),
      })],
      ending,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => undefined });
    const call = host.run(
      entry,
      {
        candidate: makeCandidate({ upstreamId: 'up_emb', modelId: 'text-embedding-3-large' }),
        payload: { model: 'text-embedding-3-large', input: 'hello' },
      },
      { services: makeServices() },
    );
    const res = await call;

    const entries = await host.read(res.usage);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      modelIdentity: {
        upstream: 'up_emb',
        model: 'text-embedding-3-large',
        modelKey: 'text-embedding-3-large-billed',
      },
      billableUsage: billable(42, 0),
    });
    host.discard(call);
    host.close();
  });

  test('retains already-observed streaming usage when a mid-stream Err follows', async () => {
    const items: Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>[] = [
      {
        ok: true,
        value: {
          id: 'cmpl_1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'gpt-5',
          choices: [],
          usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
        },
      },
      {
        ok: false,
        error: { kind: 'transport', cause: new Error('dropped'), message: 'connection dropped' },
      },
    ];

    const { host, call, result } = await runChatUsagePipeline(
      {
        createStreamReader: () => event => {
          if ('usage' in event && event.usage != null) {
            return {
              billableUsage: billable(event.usage.prompt_tokens, event.usage.completion_tokens),
            };
          }
          return null;
        },
      },
      scope => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
            for (const item of items) yield item;
          }),
        },
      }),
    );

    expect(result.outcome.kind).toBe('stream');
    if (result.outcome.kind === 'stream') {
      const seen: typeof items = [];
      for await (const item of host.read(result.outcome.stream)) {
        seen.push(item);
      }
      expect(seen).toHaveLength(2);
      expect(seen[1]!.ok).toBe(false);
    }

    const entries = await host.read(result.usage);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.billableUsage).toEqual(billable(100, 25));
    host.discard(call);
    host.close();
  });

  test('emits a single empty-quantities request entry when streaming succeeds without tokens, and empty array when failing before tokens', async () => {
    const okRun = await runChatUsagePipeline(
      { createStreamReader: () => () => null },
      scope => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield {
              ok: true,
              value: {
                id: 'cmpl_2',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-5',
                choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
              },
            };
          }),
        },
      }),
    );

    if (okRun.result.outcome.kind === 'stream') {
      for await (const _item of okRun.host.read(okRun.result.outcome.stream)) {
        // drain
      }
    }
    expect(await okRun.host.read(okRun.result.usage)).toEqual([
      expect.objectContaining({ billableUsage: null }),
    ]);
    okRun.host.discard(okRun.call);
    okRun.host.close();

    const failRun = await runChatUsagePipeline(
      { createStreamReader: () => () => null },
      scope => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: false, error: { kind: 'transport', cause: new Error('reset'), message: 'reset before usage' } };
          }),
        },
      }),
    );

    if (failRun.result.outcome.kind === 'stream') {
      for await (const _item of failRun.host.read(failRun.result.outcome.stream)) {
        // drain
      }
    }
    expect(await failRun.host.read(failRun.result.usage)).toEqual([]);
    failRun.host.discard(failRun.call);
    failRun.host.close();
  });
});

import { describe, expect, test, vi } from 'vitest';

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
import { createComputeUsageStage } from '../../../../../src/data-plane/pipelines/common/stages/compute-usage.ts';
import {
  createMeasurePerformanceStage,
  type MeasurePerformanceStageOptions,
} from '../../../../../src/data-plane/pipelines/common/stages/measure-performance.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  createHostScope,
  optional,
  required,
  type Deferred,
  type ProducerScope,
} from '@floway-dev/pipeline';
import type { BillableUsage, ProtocolStreamError } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { UpstreamOutcome, UpstreamPayload, UpstreamRecord } from '@floway-dev/upstream';

const buildCustomUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_custom',
  kind: 'custom',
  name: 'Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00Z',
  updatedAt: '2026-06-01T00:00:00Z',
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
  state: null,
  ...overrides,
});

const billable = (input: number, output: number): BillableUsage => ({
  input,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  output,
});

const testAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_perf_test',
    userId: 1,
    name: 'perf-test',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: 3600,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: false },
};

const makeCandidate = (): ModelCandidate => ({
  upstream: stubUpstreamSnapshot({ id: 'up_perf', name: 'PerfUpstream', kind: 'custom' }),
  model: stubUpstreamModel({ id: 'gpt-5', upstreamModelId: 'gpt-5' }),
});

const runChatPerfPipeline = async (options: {
  readonly perf: MeasurePerformanceStageOptions<'openaiChatCompletions'>;
  readonly terminal: (scope: ProducerScope<GatewayServices>) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiChatCompletions'>;
  }>;
  readonly withDump?: boolean;
}) => {
  const repo = new InMemoryRepo();
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id: 'up_perf', name: 'PerfUpstream' }));
  installDumpStubs(initDumpStore, initDumpBroker);
  const recordSampleSpy = vi.spyOn(repo.performance, 'recordSample');
  const recordZeroOutputErrorSpy = vi.spyOn(repo.performance, 'recordZeroOutputError');
  const recordNeutralSpy = vi.spyOn(repo.performance, 'recordNeutral');

  const dump = options.withDump
    ? new DumpAccumulator(
        { id: testAuth.apiKey.id, dumpRetentionSeconds: 3600 },
        { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 2, streamError: null },
        new Uint8Array([123, 125]),
        Date.now(),
        repo,
      )
    : undefined;
  const services = createGatewayServices({
    auth: testAuth,
    repo,
    runtimeLocation: 'TEST',
    plugins: new Map(),
    serverSecret: '00'.repeat(32),
    ...(dump !== undefined ? { dump } : {}),
  });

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
    execute: async (_facts, scope) => await options.terminal(scope),
  });

  const entry = asEntry(space.compose('test:measure-performance', {
    entry: {
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      createMeasurePerformanceStage<'openaiChatCompletions'>(options.perf),
      createComputeUsageStage<'openaiChatCompletions'>({
        createStreamReader: () => event => {
          if ('usage' in event && event.usage != null) {
            return {
              billableUsage: billable(event.usage.prompt_tokens, event.usage.completion_tokens),
            };
          }
          return null;
        },
      }),
    ],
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

  const call = host.run(entry, { candidate: makeCandidate(), payload }, { services });
  const result = await call;
  return {
    repo,
    dump,
    host,
    call,
    controller,
    waitUntilTasks,
    result,
    recordSampleSpy,
    recordZeroOutputErrorSpy,
    recordNeutralSpy,
  };
};

describe('createMeasurePerformanceStage', () => {
  test('taps usage via wrapDeferred without double-reading, records TTFT/TPOT, and marks dump capture complete', async () => {
    let readerToCancel: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const run = await runChatPerfPipeline({
      withDump: true,
      perf: {
        operation: 'chat',
        isFirstOutputToken: event => 'choices' in event && Boolean(event.choices[0]?.delta?.content),
        isTerminalComplete: event => 'choices' in event && event.choices[0]?.finish_reason === 'stop',
      },
      terminal: async scope => {
        const openKeepAlive = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
          },
        });
        const fetcher = scope.services.dump!.http.wrapFetcher(
          async () => new Response(openKeepAlive, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
          'up_perf',
        );
        const res = await fetcher('https://upstream.test/v1/chat/completions', { method: 'POST', body: new Uint8Array([123, 125]) });
        readerToCancel = res.body!.getReader();
        await readerToCancel.read();

        const startedAt = performance.now() - 25;
        return {
          http: { status: 200, headers: [], body: null, startedAt },
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield {
                ok: true,
                value: {
                  id: 'cmpl_1',
                  object: 'chat.completion.chunk',
                  created: 1,
                  model: 'gpt-5',
                  choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }],
                },
              };
              yield {
                ok: true,
                value: {
                  id: 'cmpl_1',
                  object: 'chat.completion.chunk',
                  created: 1,
                  model: 'gpt-5',
                  choices: [],
                  usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
                },
              };
            }),
          },
        };
      },
    });

    if (run.result.outcome.kind === 'stream') {
      for await (const _item of run.host.read(run.result.outcome.stream)) {
        // drain
      }
    }

    // Outer host reads the forwarded wrapped usage Deferred (single-holder custody).
    const forwardedUsage = await run.host.read(run.result.usage);
    expect(forwardedUsage).toHaveLength(1);
    expect(forwardedUsage[0]?.billableUsage).toEqual(billable(10, 12));

    // Simulate teardown abort of the lingering keep-alive socket AFTER stream completion.
    await readerToCancel!.cancel(new DOMException('teardown', 'AbortError'));
    run.host.discard(run.call);
    run.host.close();
    await Promise.all(run.waitUntilTasks);

    expect(run.dump!.http.exchanges[0]?.response?.complete).toBe(true);
    expect(run.dump!.http.exchanges[0]?.response?.error).toBeNull();
    expect(run.recordSampleSpy).toHaveBeenCalledTimes(1);
    expect(run.recordSampleSpy.mock.calls[0]?.[0]).toMatchObject({
      success: true,
      model: 'gpt-5',
      upstream: 'up_perf',
      operation: 'chat',
    });
    expect(run.recordSampleSpy.mock.calls[0]?.[0].tpotUs).toBeTypeOf('number');
  });

  test('excludes local errors and records upstream errors as zero-output failures', async () => {
    const localRun = await runChatPerfPipeline({
      perf: { operation: 'chat' },
      terminal: async () => ({
        http: null,
        outcome: { kind: 'error', error: { source: 'local', status: 400, body: 'bad input' } },
      }),
    });
    expect(await localRun.host.read(localRun.result.usage)).toEqual([]);
    localRun.host.discard(localRun.call);
    localRun.host.close();
    await Promise.all(localRun.waitUntilTasks);
    expect(localRun.recordZeroOutputErrorSpy).not.toHaveBeenCalled();
    expect(localRun.recordSampleSpy).not.toHaveBeenCalled();
    expect(localRun.recordNeutralSpy).not.toHaveBeenCalled();

    const upstreamRun = await runChatPerfPipeline({
      perf: { operation: 'chat' },
      terminal: async () => ({
        http: { status: 502, headers: [], body: null, startedAt: performance.now() },
        outcome: { kind: 'error', error: { source: 'upstream', status: 502, body: 'bad gateway' } },
      }),
    });
    expect(await upstreamRun.host.read(upstreamRun.result.usage)).toEqual([]);
    upstreamRun.host.discard(upstreamRun.call);
    upstreamRun.host.close();
    await Promise.all(upstreamRun.waitUntilTasks);
    expect(upstreamRun.recordZeroOutputErrorSpy).toHaveBeenCalledTimes(1);
  });

  test('applies abort-first rule on stream Err after abort and records in-band Ok errors as failures', async () => {
    const abortedRun = await runChatPerfPipeline({
      perf: { operation: 'chat' },
      terminal: async scope => ({
        http: { status: 200, headers: [], body: null, startedAt: performance.now() },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* (producer) {
            yield {
              ok: true,
              value: {
                id: 'cmpl_a',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-5',
                choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
              },
            };
            if (!producer.signal.aborted) {
              await new Promise<void>(resolve => {
                producer.signal.addEventListener('abort', () => resolve(), { once: true });
              });
            }
            yield {
              ok: false,
              error: { kind: 'transport', cause: new Error('aborted'), message: 'aborted' },
            };
          }),
        },
      }),
    });

    if (abortedRun.result.outcome.kind === 'stream') {
      const cursor = abortedRun.host.read(abortedRun.result.outcome.stream);
      const first = await cursor.next();
      expect(first.done).toBe(false);
      abortedRun.controller.abort(new Error('client closed'));
      for await (const _rest of cursor) {
        // drain
      }
    }
    await abortedRun.host.read(abortedRun.result.usage);
    abortedRun.host.discard(abortedRun.call);
    abortedRun.host.close();
    await Promise.all(abortedRun.waitUntilTasks);
    expect(abortedRun.recordZeroOutputErrorSpy).not.toHaveBeenCalled();
    expect(abortedRun.recordSampleSpy).not.toHaveBeenCalled();

    const inBandRun = await runChatPerfPipeline({
      perf: {
        operation: 'chat',
        isInBandError: event => 'choices' in event && event.choices[0]?.finish_reason === 'content_filter',
      },
      terminal: async scope => ({
        http: { status: 200, headers: [], body: null, startedAt: performance.now() },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield {
              ok: true,
              value: {
                id: 'cmpl_b',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'gpt-5',
                choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }],
              },
            };
          }),
        },
      }),
    });
    if (inBandRun.result.outcome.kind === 'stream') {
      for await (const _item of inBandRun.host.read(inBandRun.result.outcome.stream)) {
        // drain
      }
    }
    await inBandRun.host.read(inBandRun.result.usage);
    inBandRun.host.discard(inBandRun.call);
    inBandRun.host.close();
    await Promise.all(inBandRun.waitUntilTasks);
    expect(inBandRun.recordZeroOutputErrorSpy).toHaveBeenCalledTimes(1);
  });
});

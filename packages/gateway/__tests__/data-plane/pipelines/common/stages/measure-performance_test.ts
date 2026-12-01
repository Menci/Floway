import { expect, test, vi } from 'vitest';

import { gatewayFactsFor, type UsageObservation } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createMeasurePerformanceStage } from '../../../../../src/data-plane/pipelines/common/stages/measure-performance.ts';
import { createTestGatewayServices, createTestHost, httpHead } from '../helpers.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, required, type Deferred } from '@floway-dev/pipeline';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type {
  ProtocolStreamError,
  UpstreamEvent,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const chunk = (content?: string): UpstreamEvent<'openaiChatCompletions'> => ({
  id: 'c1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'gpt-5',
  choices: content === undefined ? [] : [{ index: 0, delta: { content }, finish_reason: null }],
});

test('measure-performance records TTFT/TPOT for chat streams, flags in-band 200 errors as failed, and preserves response canary', async () => {
  const base = gatewayFactsFor<'openaiChatCompletions'>();
  const canary = createResponseCanary(base);
  const { repo, services } = createTestGatewayServices({ runtimeLocation: 'SJC' });
  const nowSpy = vi.spyOn(performance, 'now');

  const entryFacts = {
    upstream: stubUpstreamSnapshot({ id: 'up_perf', kind: 'custom' }),
    model: stubUpstreamModelSnapshot({ id: 'gpt-5', upstreamModelId: 'gpt-5' }),
  };

  try {
    // 1. Clean chat stream with TTFT = 50ms (150 - 100), TPOT = 25_000us ((250 - 150)*1000 / (5 - 1))
    nowSpy.mockReturnValueOnce(150).mockReturnValueOnce(250);
    const { host: host1, errors: errors1, flushBackground: flush1 } = createTestHost();
    const downstream1 = canary.space.defineStage({
      name: 'stream-ok',
      request: { needs: {} },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          usage: required<Deferred<UsageObservation>>(),
        },
      },
      async execute(_facts, scope) {
        const stream = scope.createStream<UpstreamEvent<'openaiChatCompletions'>, ProtocolStreamError>(async function* () {
          yield { ok: true, value: chunk('hello') };
          yield { ok: true, value: chunk(' world') };
        });
        const usage = scope.createDeferred(async (): Promise<UsageObservation> => ({
          kind: 'observed',
          modelKey: 'gpt-5',
          usage: [{ quantities: { input_tokens: '10', output_tokens: '5' }, pricingFacts: {}, reported: true }],
        }));
        return { http: httpHead(200, [], 100), outcome: { kind: 'stream', stream }, usage };
      },
    });
    const pipeline1 = canary.space.compose('test.perf.stream-ok', {
      entry: { upstream: required<UpstreamSnapshot>(), model: required<UpstreamModelSnapshot>() },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        usage: required<Deferred<UsageObservation>>(),
      },
      stages: [
        canary.assert,
        createMeasurePerformanceStage<'openaiChatCompletions'>({
          operation: 'chat',
          isFirstOutput: ev => ev.choices.some(c => Boolean(c.delta.content)),
        }),
        canary.inject,
      ],
      ending: downstream1,
    });
    const call1 = host1.run(asEntry(pipeline1), entryFacts, { services });
    const res1 = await call1;
    if (res1.outcome.kind === 'stream') {
      for await (const _item of host1.read(res1.outcome.stream)) {
        // drain
      }
    }
    await host1.read(res1.usage);
    host1.discard(call1);
    host1.close();
    await flush1();
    expect(errors1).toEqual([]);

    const rows1 = await repo.performance.listAll();
    expect(rows1).toHaveLength(1);
    expect(rows1[0]).toMatchObject({
      operation: 'chat',
      runtimeLocation: 'SJC',
      upstream: 'up_perf',
      model: 'gpt-5',
      requests: 1,
      ttftSamplesOk: 1,
      errorsWithOutput: 0,
      errorsNoOutput: 0,
      neutral: 0,
      ttftMsSum: 50,
      tpotSamples: 1,
      tpotUsSum: 25_000,
    });

    // 2. In-band 200 error event records failure even when stream terminates cleanly
    const { host: host2, errors: errors2, flushBackground: flush2 } = createTestHost();
    const downstream2 = base.defineStage({
      name: 'stream-inband-error',
      request: { needs: {} },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          usage: required<Deferred<UsageObservation>>(),
        },
      },
      async execute(_facts, scope) {
        const stream = scope.createStream<UpstreamEvent<'openaiChatCompletions'>, ProtocolStreamError>(async function* () {
          yield { ok: true, value: chunk('ERROR_SENTINEL') };
        });
        const usage = scope.createDeferred(async (): Promise<UsageObservation> => ({ kind: 'observed', usage: [] }));
        return { http: httpHead(200, [], 100), outcome: { kind: 'stream', stream }, usage };
      },
    });
    const pipeline2 = base.compose('test.perf.inband-error', {
      entry: { upstream: required<UpstreamSnapshot>(), model: required<UpstreamModelSnapshot>() },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        usage: required<Deferred<UsageObservation>>(),
      },
      stages: [
        createMeasurePerformanceStage<'openaiChatCompletions'>({
          operation: 'chat',
          isInBandErrorEvent: ev => ev.choices.some(c => c.delta.content === 'ERROR_SENTINEL'),
        }),
      ],
      ending: downstream2,
    });
    const call2 = host2.run(asEntry(pipeline2), entryFacts, { services });
    const res2 = await call2;
    if (res2.outcome.kind === 'stream') {
      for await (const _item of host2.read(res2.outcome.stream)) {
        // drain
      }
    }
    await host2.read(res2.usage);
    host2.discard(call2);
    host2.close();
    await flush2();
    expect(errors2).toEqual([]);

    const rows2 = await repo.performance.listAll();
    expect(rows2).toHaveLength(1);
    expect(rows2[0]).toMatchObject({ requests: 2, ttftSamplesOk: 1, errorsNoOutput: 1, errorsWithOutput: 0 });
  } finally {
    nowSpy.mockRestore();
  }
});

test('measure-performance enforces abort-first exclusion, ignores local errors, and records upstream errors & non-chat scalars', async () => {
  const base = gatewayFactsFor<'openaiEmbeddings'>();
  const { repo, services } = createTestGatewayServices({ runtimeLocation: 'NRT' });
  const entryFacts = {
    upstream: stubUpstreamSnapshot({ id: 'up_emb', kind: 'custom' }),
    model: stubUpstreamModelSnapshot({ id: 'emb-3', upstreamModelId: 'emb-3' }),
  };

  const runScalar = async (
    name: string,
    status: number,
    outcome: UpstreamOutcome<'openaiEmbeddings'>,
    abortBefore = false,
  ) => {
    const { host, controller, errors, flushBackground } = createTestHost();
    if (abortBefore) controller.abort(new Error('client aborted'));
    const downstream = base.defineStage({
      name: `${name}.downstream`,
      request: { needs: {} },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          usage: required<Deferred<UsageObservation>>(),
        },
      },
      async execute(_facts, scope) {
        return {
          http: httpHead(status),
          outcome,
          usage: scope.createDeferred(async (): Promise<UsageObservation> => ({ kind: 'local' })),
        };
      },
    });
    const pipeline = base.compose(name, {
      entry: { upstream: required<UpstreamSnapshot>(), model: required<UpstreamModelSnapshot>() },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usage: required<Deferred<UsageObservation>>(),
      },
      stages: [createMeasurePerformanceStage<'openaiEmbeddings'>({ operation: 'embeddings' })],
      ending: downstream,
    });
    const call = host.run(asEntry(pipeline), entryFacts, { services });
    const res = await call;
    host.discard(res.usage);
    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
  };

  // Local error -> ignored
  await runScalar('test.perf.local-err', 400, { kind: 'error', source: 'local', error: 'bad input' });
  // Aborted upstream error -> ignored (abort-first)
  await runScalar('test.perf.aborted-err', 502, { kind: 'error', source: 'upstream', error: 'aborted' }, true);
  // Real upstream error -> recorded as failure
  await runScalar('test.perf.upstream-err', 502, { kind: 'error', source: 'upstream', error: 'bad gateway' });
  // Non-chat scalar result -> recorded as success with no TTFT
  await runScalar('test.perf.embed-ok', 200, {
    kind: 'result',
    result: { object: 'list', model: 'emb-3', data: [], usage: { prompt_tokens: 1, total_tokens: 1 } },
  });

  const rows = await repo.performance.listAll();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    operation: 'embeddings',
    runtimeLocation: 'NRT',
    requests: 2,
    ttftSamplesOk: 0,
    errorsWithOutput: 0,
    errorsNoOutput: 1,
    neutral: 1,
    tpotSamples: 0,
  });
});

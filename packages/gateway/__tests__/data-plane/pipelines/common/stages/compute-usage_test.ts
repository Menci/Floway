import { expect, test } from 'vitest';

import { gatewayFactsFor, type UsageObservation } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createComputeUsageStage } from '../../../../../src/data-plane/pipelines/common/stages/compute-usage.ts';
import { createTestGatewayServices, createTestHost, httpHead } from '../helpers.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type {
  ProtocolStreamError,
  UpstreamEvent,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const embedPayload: OpenAIEmbeddingsPayload = {
  model: 'emb-3',
  input: 'hello',
};

const chatPayload: OpenAIChatCompletionsPayloadEx = {
  model: 'gpt-5',
  messages: [{ role: 'user', content: 'hi' }],
};

test('compute-usage consumes usageModelKey, falls back to model.upstreamModelId, respects emptyBillable and abort-first, and preserves response canary', async () => {
  const base = gatewayFactsFor<'openaiEmbeddings'>();
  const canary = createResponseCanary(base);
  const { services } = createTestGatewayServices();

  const makeScalarPipeline = (
    name: string,
    stage: ReturnType<typeof createComputeUsageStage<'openaiEmbeddings'>>,
    produce: () => { http: HttpResponseFact | null; outcome: UpstreamOutcome<'openaiEmbeddings'>; usageModelKey?: string },
  ) => {
    const downstream = canary.space.defineStage({
      name: `${name}.downstream`,
      request: { needs: {} },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          usageModelKey: optional<string>(),
        },
      },
      async execute() {
        return produce();
      },
    });
    return canary.space.compose(name, {
      entry: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<OpenAIEmbeddingsPayload>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usage: required<Deferred<UsageObservation>>(),
      },
      stages: [canary.assert, stage, canary.inject],
      ending: downstream,
    });
  };

  const entryFacts = {
    upstream: stubUpstreamSnapshot({ id: 'up_1', kind: 'custom' }),
    model: stubUpstreamModelSnapshot({ id: 'emb-3', upstreamModelId: 'raw-emb-3' }),
    payload: embedPayload,
  };

  const { host, controller, errors, flushBackground } = createTestHost();
  // 1. Explicit usageModelKey is used and consumed before exit
  const p1 = makeScalarPipeline(
    'test.usage.explicit-key',
    createComputeUsageStage<'openaiEmbeddings'>({
      result: () => [{ quantities: { input_tokens: '12', output_tokens: '8' }, pricingFacts: {}, dumpTokenUsage: { input: 12, output: 8 } }],
    }),
    () => ({
      http: httpHead(200),
      outcome: { kind: 'result', result: { object: 'list', data: [] } },
      usageModelKey: 'lane-fast-emb-3',
    }),
  );
  const call1 = host.run(asEntry(p1), entryFacts, { services });
  const res1 = await call1;
  expect('usageModelKey' in res1).toBe(false);
  expect(await host.read(res1.usage)).toEqual({
    kind: 'observed',
    modelKey: 'lane-fast-emb-3',
    usage: [{ quantities: { input_tokens: '12', output_tokens: '8' }, pricingFacts: {}, reported: true }],
  });
  host.discard(call1);

  // 2. Fallback to model.upstreamModelId when usageModelKey is omitted
  const p2 = makeScalarPipeline(
    'test.usage.fallback-key',
    createComputeUsageStage<'openaiEmbeddings'>({
      result: () => [{ quantities: { input_tokens: '5' }, pricingFacts: {}, dumpTokenUsage: { input: 5 } }],
    }),
    () => ({
      http: httpHead(200),
      outcome: { kind: 'result', result: { object: 'list', data: [] } },
    }),
  );
  const call2 = host.run(asEntry(p2), entryFacts, { services });
  const res2 = await call2;
  expect(await host.read(res2.usage)).toMatchObject({ kind: 'observed', modelKey: 'raw-emb-3' });
  host.discard(call2);

  // 3. emptyBillable yields empty observed usage
  const p3 = makeScalarPipeline(
    'test.usage.empty-billable',
    createComputeUsageStage<'openaiEmbeddings'>({ emptyBillable: true }),
    () => ({
      http: httpHead(200),
      outcome: { kind: 'result', result: { object: 'list', data: [] } },
    }),
  );
  const call3 = host.run(asEntry(p3), entryFacts, { services });
  const res3 = await call3;
  expect(await host.read(res3.usage)).toEqual({ kind: 'observed', usage: [] });
  host.discard(call3);

  // 4. Scalar upstream error -> 'upstream-error', unless aborted -> 'local'
  const p4 = makeScalarPipeline(
    'test.usage.upstream-error',
    createComputeUsageStage<'openaiEmbeddings'>({ result: () => [] }),
    () => ({
      http: httpHead(500),
      outcome: { kind: 'error', source: 'upstream', error: 'boom' },
    }),
  );
  const call4 = host.run(asEntry(p4), entryFacts, { services });
  const res4 = await call4;
  expect(await host.read(res4.usage)).toEqual({ kind: 'upstream-error' });
  host.discard(call4);

  controller.abort(new Error('client cancelled'));
  const call4Aborted = host.run(asEntry(p4), entryFacts, { services });
  const res4Aborted = await call4Aborted;
  expect(await host.read(res4Aborted.usage)).toEqual({ kind: 'local' });
  host.discard(call4Aborted);

  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});

test('compute-usage stream observes frame usage before later panic and rejects deferred on early panic', async () => {
  const base = gatewayFactsFor<'openaiChatCompletions'>();
  const { services } = createTestGatewayServices();
  const entryFacts = {
    upstream: stubUpstreamSnapshot({ id: 'up_1', kind: 'custom' }),
    model: stubUpstreamModelSnapshot({ id: 'gpt-5', upstreamModelId: 'raw-gpt-5' }),
    payload: chatPayload,
  };

  // Case 1: usage observed on frame 1 stands even when frame 2 panics
  const { host: host1, errors: errors1, flushBackground: flush1 } = createTestHost();
  const streamPanicAfterUsage = base.defineStage({
    name: 'stream-panic-after-usage',
    request: { needs: {} },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(_facts, scope) {
      const stream = scope.createStream<UpstreamEvent<'openaiChatCompletions'>, ProtocolStreamError>(async function* () {
        yield {
          ok: true,
          value: {
            id: 'c1',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'gpt-5',
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          },
        };
        throw new Error('late panic');
      });
      return { http: httpHead(200), outcome: { kind: 'stream', stream } };
    },
  });
  const stage1 = createComputeUsageStage<'openaiChatCompletions'>({
    stream: () => ({
      frame: event => event.usage
        ? [{ quantities: { input_tokens: String(event.usage.prompt_tokens), output_tokens: String(event.usage.completion_tokens) }, pricingFacts: {}, dumpTokenUsage: { input: event.usage.prompt_tokens, output: event.usage.completion_tokens } }]
        : undefined,
      done: () => [],
    }),
  });
  const pipeline1 = base.compose('test.usage.stream-before-panic', {
    entry: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      usage: required<Deferred<UsageObservation>>(),
    },
    stages: [stage1],
    ending: streamPanicAfterUsage,
  });
  const call1 = host1.run(asEntry(pipeline1), entryFacts, { services });
  const res1 = await call1;
  expect(res1.outcome.kind).toBe('stream');
  if (res1.outcome.kind === 'stream') {
    const cursor = host1.read(res1.outcome.stream);
    const first = await cursor.next();
    expect(first.done).toBe(false);
    await expect(cursor.next()).rejects.toThrow('late panic');
  }
  expect(await host1.read(res1.usage)).toEqual({
    kind: 'observed',
    modelKey: 'raw-gpt-5',
    usage: [{ quantities: { input_tokens: '10', output_tokens: '4' }, pricingFacts: {}, reported: true }],
  });
  host1.discard(call1);
  host1.close();
  await flush1();
  expect(errors1).toEqual([]);

  // Case 2: stream panic BEFORE usage rejects deferred
  const { host: host2, errors: errors2, flushBackground: flush2 } = createTestHost();
  const streamPanicEarly = base.defineStage({
    name: 'stream-panic-early',
    request: { needs: {} },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(_facts, scope) {
      const stream = scope.createStream<UpstreamEvent<'openaiChatCompletions'>, ProtocolStreamError>(async function* () {
        throw new Error('early panic');
      });
      return { http: httpHead(200), outcome: { kind: 'stream', stream } };
    },
  });
  const stage2 = createComputeUsageStage<'openaiChatCompletions'>({
    stream: () => ({ frame: () => undefined, done: () => [] }),
  });
  const pipeline2 = base.compose('test.usage.stream-early-panic', {
    entry: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      usage: required<Deferred<UsageObservation>>(),
    },
    stages: [stage2],
    ending: streamPanicEarly,
  });
  const call2 = host2.run(asEntry(pipeline2), entryFacts, { services });
  const res2 = await call2;
  if (res2.outcome.kind === 'stream') {
    const cursor = host2.read(res2.outcome.stream);
    await expect(cursor.next()).rejects.toThrow('early panic');
  }
  await expect(host2.read(res2.usage)).rejects.toThrow('early panic');
  host2.discard(call2);
  host2.close();
  await flush2();
  expect(errors2).toEqual([]);

  // Case 3: synchronous throw from options.stream(...) rejects usage deferred instead of leaving it unsettled
  const { host: host3, errors: errors3, flushBackground: flush3 } = createTestHost();
  const streamOk = base.defineStage({
    name: 'stream-reader-throw',
    request: { needs: {} },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(_facts, scope) {
      const stream = scope.createStream<UpstreamEvent<'openaiChatCompletions'>, ProtocolStreamError>(async function* () {
        yield {
          ok: true,
          value: { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-5', choices: [] },
        };
      });
      return { http: httpHead(200), outcome: { kind: 'stream', stream } };
    },
  });
  const stage3 = createComputeUsageStage<'openaiChatCompletions'>({
    stream: () => {
      throw new Error('reader factory bug');
    },
  });
  const pipeline3 = base.compose('test.usage.reader-factory-throw', {
    entry: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      usage: required<Deferred<UsageObservation>>(),
    },
    stages: [stage3],
    ending: streamOk,
  });
  const call3 = host3.run(asEntry(pipeline3), entryFacts, { services });
  const res3 = await call3;
  if (res3.outcome.kind === 'stream') {
    const cursor = host3.read(res3.outcome.stream);
    await expect(cursor.next()).rejects.toThrow('reader factory bug');
  }
  await expect(host3.read(res3.usage)).rejects.toThrow('reader factory bug');
  host3.discard(call3);
  host3.close();
  await flush3();
  expect(errors3).toEqual([]);
});

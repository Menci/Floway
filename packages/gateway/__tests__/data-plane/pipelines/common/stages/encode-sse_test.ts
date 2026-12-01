import { expect, test, vi } from 'vitest';

import { gatewayFactsFor } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { clientFrame } from '../../../../../src/data-plane/pipelines/common/lib/streaming.ts';
import { createEncodeSseStage } from '../../../../../src/data-plane/pipelines/common/stages/encode-sse.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, httpHead } from '../helpers.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, required, type ManagedStream } from '@floway-dev/pipeline';
import { sseCommentFrame, sseFrame } from '@floway-dev/protocols/common';
import { createResponseCanary } from '@floway-dev/test-utils';
import type { ProtocolStreamError, UpstreamEvent, UpstreamOutcome } from '@floway-dev/upstream';

const decoder = new TextDecoder();

const chunk = (content: string): UpstreamEvent<'openaiChatCompletions'> => ({
  id: 'c1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'gpt-5',
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});

const drainBytes = async (
  host: ReturnType<typeof createTestHost>['host'],
  body: ManagedStream<Uint8Array, HttpStreamError>,
): Promise<string> => {
  let out = '';
  for await (const item of host.read(body)) {
    if (!item.ok) throw item.error.cause;
    out += decoder.decode(item.value);
  }
  return out;
};

test('encode-sse discards source stream BEFORE wrapStream on 204 null-body status and preserves response canary', async () => {
  const base = gatewayFactsFor<'openaiChatCompletions'>();
  const canary = createResponseCanary(base);
  const { services } = createTestGatewayServices();
  let streamDiscarded = false;

  const downstream = canary.space.defineStage({
    name: 'stream-204',
    request: { needs: {} },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(_facts, scope) {
      const stream = scope.createStream<UpstreamEvent<'openaiChatCompletions'>, ProtocolStreamError>(async function* () {
        try {
          yield { ok: true, value: chunk('never-sent') };
        } finally {
          streamDiscarded = true;
        }
      });
      return { http: httpHead(204), outcome: { kind: 'stream', stream } };
    },
  });

  const pipeline = canary.space.compose('test.sse.204', {
    entry: {},
    exit: { http: required<HttpResponseFact | null>() },
    stages: [
      canary.assert,
      createEncodeSseStage<'openaiChatCompletions'>({
        keepAlive: null,
        stream: () => ({
          event: ev => clientFrame(ev, sseFrame(JSON.stringify(ev))),
          error: () => [],
        }),
      }),
      canary.inject,
    ],
    ending: downstream,
  });

  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(asEntry(pipeline), {}, { services });
  const res = await call;
  expect(res.http?.status).toBe(204);
  expect(res.http?.body).toBeNull();
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
  expect(streamDiscarded).toBe(true);
});

test('encode-sse recovers from mid-stream panic by emitting panic frame, stamping dump.failed, and discarding inner stream cleanly', async () => {
  const base = gatewayFactsFor<'openaiChatCompletions'>();
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const dumpTasks: Promise<unknown>[] = [];
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { dumpTasks.push(p); },
    true,
    undefined,
    repo,
  );
  const { services } = createTestGatewayServices({ repo, apiKey, dump });

  const downstream = base.defineStage({
    name: 'stream-mid-panic',
    request: { needs: {} },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(_facts, scope) {
      const stream = scope.createStream<UpstreamEvent<'openaiChatCompletions'>, ProtocolStreamError>(async function* () {
        yield { ok: true, value: chunk('hello') };
        throw new Error('translator bug');
      });
      return { http: httpHead(200, [], 10), outcome: { kind: 'stream', stream } };
    },
  });

  const pipeline = base.compose('test.sse.panic-recovery', {
    entry: {},
    exit: { http: required<HttpResponseFact | null>() },
    stages: [
      createEncodeSseStage<'openaiChatCompletions'>({
        keepAlive: null,
        isFirstOutput: () => true,
        stream: () => ({
          event: ev => clientFrame(ev, sseFrame(ev.choices[0]?.delta.content ?? '')),
          error: () => [],
          panic: err => [{ wire: sseFrame(`PANIC:${(err as Error).message}`, 'error') }],
        }),
      }),
    ],
    ending: downstream,
  });

  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(asEntry(pipeline), {}, { services });
  const res = await call;
  expect(res.http?.status).toBe(200);
  expect(res.http?.body).not.toBeNull();
  const wire = await drainBytes(host, res.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
  expect(wire).toBe('data: hello\n\nevent: error\ndata: PANIC:translator bug\n\n');
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  dump.finalize(200, [['content-type', 'text/event-stream']]);
  await Promise.all(dumpTasks);
  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.error).toEqual({ kind: 'failed', reason: 'translator bug' });
  expect(stubs.stored[0]!.record.meta.ttftMs).not.toBeNull();
});

test('encode-sse emits keepalive while waiting and stops keepalive timer immediately when aborted', async () => {
  vi.useFakeTimers();
  try {
    const base = gatewayFactsFor<'openaiChatCompletions'>();
    const { services } = createTestGatewayServices();
    const release = Promise.withResolvers<void>();

    const downstream = base.defineStage({
      name: 'slow-stream',
      request: { needs: {} },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        },
      },
      async execute(_facts, scope) {
        const stream = scope.createStream<UpstreamEvent<'openaiChatCompletions'>, ProtocolStreamError>(async function* (producer) {
          await Promise.race([
            release.promise,
            new Promise<void>(resolve => producer.signal.addEventListener('abort', () => resolve(), { once: true })),
          ]);
          if (producer.signal.aborted) {
            yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
            return;
          }
          yield { ok: true, value: chunk('done') };
        });
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      },
    });

    const pipeline = base.compose('test.sse.keepalive', {
      entry: {},
      exit: { http: required<HttpResponseFact | null>() },
      stages: [
        createEncodeSseStage<'openaiChatCompletions'>({
          keepAlive: sseCommentFrame('ping'),
          keepAliveIntervalMs: 100,
          stream: () => ({
            event: ev => clientFrame(ev, sseFrame(ev.choices[0]?.delta.content ?? '')),
            error: () => [],
          }),
        }),
      ],
      ending: downstream,
    });

    const { host, controller, errors, flushBackground } = createTestHost();
    const call = host.run(asEntry(pipeline), {}, { services });
    const res = await call;
    const cursor = host.read(res.http!.body as ManagedStream<Uint8Array, HttpStreamError>);

    const firstPromise = cursor.next();
    await vi.advanceTimersByTimeAsync(100);
    const first = await firstPromise;
    expect(first.done).toBe(false);
    expect(first.value?.ok).toBe(true);
    if (first.value?.ok) {
      expect(decoder.decode(first.value.value)).toBe(': ping\n\n');
    }

    const secondPromise = cursor.next();
    controller.abort(new Error('client disconnected'));
    await vi.advanceTimersByTimeAsync(500);
    const second = await secondPromise;
    expect(second.done).toBe(false);
    expect(second.value?.ok).toBe(false);
    if (second.value && !second.value.ok) {
      expect(second.value.error.kind).toBe('abort');
    }
    expect(vi.getTimerCount()).toBe(0);

    release.resolve();
    host.abort(call).discard();
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test('encode-sse enforces strict abort-first on scalar errors and never synthesizes 499 when unaborted', async () => {
  const base = gatewayFactsFor<'openaiChatCompletions'>();
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });

  const runErrorCase = async (
    name: string,
    http: HttpResponseFact | null,
    source: 'upstream' | 'local',
    aborted: boolean,
  ) => {
    const dumpTasks: Promise<unknown>[] = [];
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      p => { dumpTasks.push(p); },
      true,
      undefined,
      repo,
    );
    const { services } = createTestGatewayServices({ repo, apiKey, dump });
    const downstream = base.defineStage({
      name: `${name}.downstream`,
      request: { needs: {} },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        },
      },
      async execute() {
        return {
          http,
          outcome: { kind: 'error', source, error: { message: `${source} error` } },
        };
      },
    });
    const pipeline = base.compose(name, {
      entry: {},
      exit: { http: required<HttpResponseFact | null>() },
      stages: [
        createEncodeSseStage<'openaiChatCompletions'>({
          keepAlive: null,
          stream: () => ({ event: () => null, error: () => [] }),
        }),
      ],
      ending: downstream,
    });
    const { host, controller, errors, flushBackground } = createTestHost();
    if (aborted) controller.abort(new Error('sse client gone'));
    const call = host.run(asEntry(pipeline), {}, { services });
    const result = await call;
    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
    dump.finalize(result.http?.status ?? 500, []);
    await Promise.all(dumpTasks);
    return { result, record: stubs.stored.at(-1)!.record };
  };

  const abortedCase = await runErrorCase('test.sse.aborted-upstream', httpHead(503), 'upstream', true);
  expect(abortedCase.result.http?.status).toBe(499);
  expect(abortedCase.record.meta.error).toEqual({ kind: 'failed', reason: 'sse client gone' });

  const localNull = await runErrorCase('test.sse.local-null', null, 'local', false);
  expect(localNull.result.http?.status).toBe(500);
  expect(localNull.record.meta.error).toEqual({ kind: 'gateway' });
});

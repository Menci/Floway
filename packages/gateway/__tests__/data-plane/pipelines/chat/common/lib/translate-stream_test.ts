import { expect, test } from 'vitest';

import { transformProtocolFrames } from '../../../../../../src/data-plane/pipelines/chat/common/lib/stream-transform.ts';
import { translateChatStream } from '../../../../../../src/data-plane/pipelines/chat/common/lib/translate-stream.ts';
import { createTestGatewayServices, createTestHost } from '../../../common/helpers.ts';
import { asEntry, defineFacts, required, type ManagedStream } from '@floway-dev/pipeline';
import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { ProtocolStreamError } from '@floway-dev/upstream';

interface TestEvent {
  readonly id: number;
  readonly terminal?: boolean;
}

test('translateChatStream discards remaining upstream frames without blocking when translate stops early', async () => {
  const space = defineFacts<object, { stream: ManagedStream<TestEvent, ProtocolStreamError> }>();
  const blockedGate = Promise.withResolvers<void>();
  let drainedTail = false;

  const ending = space.defineStage({
    name: 'test.translate-early-stop',
    request: { needs: {} },
    return: { provides: { stream: required<ManagedStream<TestEvent, ProtocolStreamError>>() } },
    async execute(_facts, scope) {
      const upstream = scope.createStream<TestEvent, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { id: 1, terminal: true } };
        await blockedGate.promise;
        drainedTail = true;
        yield { ok: true, value: { id: 2 } };
      });
      const translated = translateChatStream<TestEvent, TestEvent>(
        upstream,
        scope,
        { source: 'openaiChatCompletions', target: 'anthropicMessages' },
        async function* (frames) {
          for await (const frame of frames) {
            if (frame.type === 'event') {
              yield eventFrame({ id: frame.event.id * 10 });
              if (frame.event.terminal) return;
            }
          }
        },
      );
      return { stream: translated };
    },
  });

  const entry = asEntry(space.compose('test.translate-early-stop', {
    entry: {},
    exit: { stream: required<ManagedStream<TestEvent, ProtocolStreamError>>() },
    stages: [],
    ending,
  }));

  const { host, errors, flushBackground } = createTestHost();
  const { services } = createTestGatewayServices();
  const call = host.run(entry, {}, { services });
  const { stream } = await call;

  const received: TestEvent[] = [];
  for await (const item of host.read(stream)) {
    expect(item.ok).toBe(true);
    if (item.ok) received.push(item.value);
  }

  // Downstream completed immediately while upstream is still blocked on blockedGate.
  expect(received).toEqual([{ id: 10 }]);
  expect(drainedTail).toBe(false);

  host.discard(call);
  host.close();
  blockedGate.resolve();
  await flushBackground();
  expect(drainedTail).toBe(true);
  expect(errors).toEqual([]);
});

test('translateChatStream propagates terminal Err without prematurely discarding before yield', async () => {
  const space = defineFacts<object, { stream: ManagedStream<TestEvent, ProtocolStreamError> }>();
  let upstreamFinallyRan = false;
  let sawErrorBeforeUpstreamFinally = false;

  const ending = space.defineStage({
    name: 'test.translate-err',
    request: { needs: {} },
    return: { provides: { stream: required<ManagedStream<TestEvent, ProtocolStreamError>>() } },
    async execute(_facts, scope) {
      const upstream = scope.createStream<TestEvent, ProtocolStreamError>(async function* () {
        try {
          yield { ok: true, value: { id: 1 } };
          yield { ok: false, error: { kind: 'protocol', cause: new Error('upstream boom'), event: { type: 'error', error: { message: 'boom' } } } };
        } finally {
          upstreamFinallyRan = true;
        }
      });
      const translated = translateChatStream<TestEvent, TestEvent>(
        upstream,
        scope,
        { source: 'openaiChatCompletions', target: 'anthropicMessages' },
        async function* (frames) {
          for await (const frame of frames) {
            yield frame;
          }
        },
      );
      return { stream: translated };
    },
  });

  const entry = asEntry(space.compose('test.translate-err', {
    entry: {},
    exit: { stream: required<ManagedStream<TestEvent, ProtocolStreamError>>() },
    stages: [],
    ending,
  }));

  const { host, errors, flushBackground } = createTestHost();
  const { services } = createTestGatewayServices();
  const call = host.run(entry, {}, { services });
  const { stream } = await call;

  const results: Array<{ ok: boolean }> = [];
  for await (const item of host.read(stream)) {
    if (!item.ok) sawErrorBeforeUpstreamFinally = !upstreamFinallyRan;
    results.push({ ok: item.ok });
  }

  expect(results).toEqual([{ ok: true }, { ok: false }]);
  expect(sawErrorBeforeUpstreamFinally).toBe(true);
  host.discard(call);
  host.close();
  await flushBackground();
  expect(upstreamFinallyRan).toBe(true);
  expect(errors).toEqual([]);
});

test('transformProtocolFrames delivers doneFrame on clean EOF and discards non-blockingly on early exit', async () => {
  const space = defineFacts<object, { stream: ManagedStream<TestEvent, ProtocolStreamError> }>();
  const seenFrameTypes: string[] = [];

  const ending = space.defineStage({
    name: 'test.transform-done',
    request: { needs: {} },
    return: { provides: { stream: required<ManagedStream<TestEvent, ProtocolStreamError>>() } },
    async execute(_facts, scope) {
      const upstream = scope.createStream<TestEvent, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { id: 1 } };
      });
      const transformed = scope.wrapStream(
        upstream,
        (inner, producer) => transformProtocolFrames<TestEvent, TestEvent>(
          inner,
          producer,
          async function* (frames: AsyncIterable<ProtocolFrame<TestEvent>>) {
            for await (const frame of frames) {
              seenFrameTypes.push(frame.type);
              if (frame.type === 'done') {
                yield eventFrame({ id: 99 });
              }
              yield frame;
            }
          },
        ),
      );
      return { stream: transformed };
    },
  });

  const entry = asEntry(space.compose('test.transform-done', {
    entry: {},
    exit: { stream: required<ManagedStream<TestEvent, ProtocolStreamError>>() },
    stages: [],
    ending,
  }));

  const { host, errors, flushBackground } = createTestHost();
  const { services } = createTestGatewayServices();
  const call = host.run(entry, {}, { services });
  const { stream } = await call;

  const events: TestEvent[] = [];
  for await (const item of host.read(stream)) {
    if (item.ok) events.push(item.value);
  }

  expect(seenFrameTypes).toEqual(['event', 'done']);
  expect(events).toEqual([{ id: 1 }, { id: 99 }]);

  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});

test('translateChatStream ignores error:null frames and strips untranslated foreign error events', async () => {
  interface NullableErrorEvent {
    readonly id?: number;
    readonly error?: null;
  }
  const space = defineFacts<object, { stream: ManagedStream<NullableErrorEvent, ProtocolStreamError> }>();

  const ending = space.defineStage({
    name: 'test.translate-foreign-err',
    request: { needs: {} },
    return: { provides: { stream: required<ManagedStream<NullableErrorEvent, ProtocolStreamError>>() } },
    async execute(_facts, scope) {
      const upstream = scope.createStream<NullableErrorEvent, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { id: 1, error: null } };
        yield {
          ok: false,
          error: {
            kind: 'protocol',
            cause: new Error('malformed upstream chunk'),
            event: { foreignChunk: 'raw-non-error', error: null },
            eventName: 'message_delta',
          },
        };
      });
      const translated = translateChatStream<NullableErrorEvent, NullableErrorEvent>(
        upstream,
        scope,
        { source: 'openaiChatCompletions', target: 'anthropicMessages' },
        async function* (frames) {
          for await (const frame of frames) {
            if (frame.type === 'event') yield frame;
          }
        },
      );
      return { stream: translated };
    },
  });

  const entry = asEntry(space.compose('test.translate-foreign-err', {
    entry: {},
    exit: { stream: required<ManagedStream<NullableErrorEvent, ProtocolStreamError>>() },
    stages: [],
    ending,
  }));

  const { host, errors, flushBackground } = createTestHost();
  const { services } = createTestGatewayServices();
  const call = host.run(entry, {}, { services });
  const { stream } = await call;

  const okEvents: NullableErrorEvent[] = [];
  let terminalError: ProtocolStreamError | undefined;
  for await (const item of host.read(stream)) {
    if (item.ok) okEvents.push(item.value);
    else terminalError = item.error;
  }

  expect(okEvents).toEqual([{ id: 1, error: null }]);
  expect(terminalError).toBeDefined();
  expect(terminalError?.kind).toBe('protocol');
  if (terminalError?.kind === 'protocol') {
    expect(terminalError.event).toBeUndefined();
    expect(terminalError.eventName).toBeUndefined();
    expect(terminalError.cause).toBeInstanceOf(Error);
  }

  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});

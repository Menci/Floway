import {
  abortedOperationStreamReason,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
} from './errors.ts';
import { createStreamKeepAliveWaiter } from './keepalive.ts';
import type { GatewayServices } from '../space.ts';
import {
  createStream,
  err,
  ok,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { SseWritableFrame } from '@floway-dev/protocols/common';
import type {
  AbortedFailure,
  OperationStreamError,
} from '@floway-dev/upstream';

export interface SseStreamHandlers<TEvent> {
  readonly keepAliveFrame: SseWritableFrame;
  readonly panicLogMessage: string;
  readonly onEvent: (
    event: TEvent,
    producer: StageScope<GatewayServices>,
  ) => readonly SseWritableFrame[];
  readonly onEof?: (producer: StageScope<GatewayServices>) => readonly SseWritableFrame[];
  readonly onStreamError: (
    error: Error,
    producer: StageScope<GatewayServices>,
  ) => readonly SseWritableFrame[];
  readonly onPanic: (
    panic: unknown,
    producer: StageScope<GatewayServices>,
  ) => readonly SseWritableFrame[];
}

export const wrapSseStream = <TEvent>(
  scope: StageScope<GatewayServices>,
  stream: Stream<TEvent, OperationStreamError>,
  createHandlers: (producer: StageScope<GatewayServices>) => SseStreamHandlers<TEvent>,
): Stream<SseWritableFrame, AbortedFailure> =>
  createStream<Result<SseWritableFrame, AbortedFailure>, StageScope<GatewayServices>>(
    scope,
    producer =>
      (async function* () {
        const reader = producer.open(stream);
        const handlers = createHandlers(producer);
        const signal = producer.signal;
        const keepAlive = createStreamKeepAliveWaiter<TEvent, OperationStreamError>(signal);
        let pending: Promise<IteratorResult<Result<TEvent, OperationStreamError>>> | null = null;
        let reachedNativeDone = false;

        try {
          while (true) {
            pending ??= reader.next();
            const raced = await keepAlive.wait(pending);
            if (raced.kind === 'keepalive') {
              if (!signal.aborted) yield ok(handlers.keepAliveFrame);
              continue;
            }
            if (raced.kind === 'aborted') {
              void pending.catch(() => {});
              pending = null;
              yield err(signal.reason === undefined
                ? { kind: 'aborted' }
                : { kind: 'aborted', reason: signal.reason });
              reader.discard();
              return;
            }

            pending = null;
            const { step } = raced;
            if (step.done) {
              reachedNativeDone = true;
              if (handlers.onEof !== undefined && !signal.aborted) {
                for (const frame of handlers.onEof(producer)) {
                  yield ok(frame);
                }
              }
              return;
            }

            const item = step.value;
            if (!item.ok) {
              if (signal.aborted || isAbortedOperationStreamError(item.error)) {
                const reason = abortedOperationStreamReason(item.error, signal);
                yield err(reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason });
                reader.discard();
                return;
              }
              const streamError = operationStreamErrorToError(item.error);
              producer.services.dump?.failed(streamError);
              for (const frame of handlers.onStreamError(streamError, producer)) {
                yield ok(frame);
              }
              reader.discard();
              return;
            }

            for (const frame of handlers.onEvent(item.value, producer)) {
              yield ok(frame);
            }
          }
        } catch (panic) {
          if (pending !== null) void pending.catch(() => {});
          if (!signal.aborted) {
            producer.log.error(handlers.panicLogMessage, panic);
            producer.services.dump?.failed(panic);
            for (const frame of handlers.onPanic(panic, producer)) {
              yield ok(frame);
            }
            reader.discard();
            return;
          }
          reader.discard();
          throw panic;
        } finally {
          keepAlive.dispose();
          if (!reachedNativeDone) {
            reader.discard();
          }
        }
      })(),
    { moveResources: [stream] },
  );

import {
  abortedOperationStreamReason,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
} from './errors.ts';
import {
  COMMENT_KEEP_ALIVE_FRAME,
  createStreamKeepAliveWaiter,
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
} from './keepalive.ts';
import type { GatewayServices } from '../space.ts';
import {
  createStream,
  err,
  ok,
  type Result,
  type Scope,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { SseWritableFrame } from '@floway-dev/protocols/common';
import type {
  AbortedFailure,
  OperationStreamError,
} from '@floway-dev/upstream';

export interface SseStreamHandlers<TEvent> {
  readonly panicLogMessage?: string;
  readonly onEvent: (
    event: TEvent,
    producer: StageScope<GatewayServices>,
  ) => readonly SseWritableFrame[];
  readonly onEof?: (producer: StageScope<GatewayServices>) => readonly SseWritableFrame[];
  readonly onError: (
    error: unknown,
    producer: StageScope<GatewayServices>,
  ) => readonly SseWritableFrame[];
}

// Pure protocol-to-SSE stream codec: transforms typed protocol events, stream
// errors, and mid-stream panics into writable SSE frames without transport
// keep-alive timers.
export const frameSseStream = <TEvent>(
  scope: StageScope<GatewayServices>,
  stream: Stream<TEvent, OperationStreamError>,
  createHandlers: (producer: StageScope<GatewayServices>) => SseStreamHandlers<TEvent>,
  defaultPanicLogMessage = 'Mid-stream panic while encoding SSE response',
): Stream<SseWritableFrame, AbortedFailure> =>
  createStream(
    scope,
    producer =>
      (async function* (): AsyncGenerator<Result<SseWritableFrame, AbortedFailure>> {
        const reader = producer.open(stream);
        const handlers = createHandlers(producer);
        const signal = producer.signal;
        let reachedNativeDone = false;

        try {
          for await (const item of reader) {
            if (signal.aborted) {
              yield err(signal.reason === undefined
                ? { kind: 'aborted' }
                : { kind: 'aborted', reason: signal.reason });
              reader.discard();
              return;
            }

            if (!item.ok) {
              if (isAbortedOperationStreamError(item.error)) {
                const reason = abortedOperationStreamReason(item.error, signal);
                yield err(reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason });
                reader.discard();
                return;
              }
              const streamError = operationStreamErrorToError(item.error);
              producer.services.dump?.failed(streamError);
              for (const frame of handlers.onError(streamError, producer)) {
                yield ok(frame);
              }
              reader.discard();
              return;
            }

            for (const frame of handlers.onEvent(item.value, producer)) {
              yield ok(frame);
            }
          }

          reachedNativeDone = true;
          if (handlers.onEof !== undefined && !signal.aborted) {
            for (const frame of handlers.onEof(producer)) {
              yield ok(frame);
            }
          }
        } catch (panic) {
          if (!signal.aborted) {
            producer.log.error(handlers.panicLogMessage ?? defaultPanicLogMessage, panic);
            producer.services.dump?.failed(panic);
            for (const frame of handlers.onError(panic, producer)) {
              yield ok(frame);
            }
            reader.discard();
            return;
          }
          reader.discard();
          throw panic;
        } finally {
          if (!reachedNativeDone) {
            reader.discard();
          }
        }
      })(),
    { moveResources: [stream] },
  );

// Transport-level SSE keep-alive wrapper: injects periodic idle keep-alive
// frames and races pending downstream pulls against client abort.
export const withSseKeepAlive = (
  scope: Scope,
  stream: Stream<SseWritableFrame, AbortedFailure>,
  keepAliveFrame: SseWritableFrame = COMMENT_KEEP_ALIVE_FRAME,
  intervalMs = DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
): Stream<SseWritableFrame, AbortedFailure> =>
  createStream(
    scope,
    producer =>
      (async function* (): AsyncGenerator<Result<SseWritableFrame, AbortedFailure>> {
        const reader = producer.open(stream);
        const signal = producer.signal;
        const keepAlive = createStreamKeepAliveWaiter<SseWritableFrame, AbortedFailure>(signal, intervalMs);
        let pending: Promise<IteratorResult<Result<SseWritableFrame, AbortedFailure>>> | null = null;
        let reachedNativeDone = false;

        try {
          while (true) {
            pending ??= reader.next();
            const raced = await keepAlive.wait(pending);
            if (raced.kind === 'keepalive') {
              if (!signal.aborted) yield ok(keepAliveFrame);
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
              return;
            }

            yield step.value;
            if (!step.value.ok) {
              reader.discard();
              return;
            }
          }
        } catch (panic) {
          if (pending !== null) void pending.catch(() => {});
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

import { waitForStreamStepOrKeepAlive } from './keepalive.ts';
import {
  abortedOperationStreamReason,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
} from './stream-error.ts';
import { toInternalDebugError } from '../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import type { GatewayServices } from '../space.ts';
import {
  err,
  ok,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  HttpTransportFailure,
  OperationStreamError,
} from '@floway-dev/upstream';

// The OpenAI SDK throws on a top-level error object, including in unnamed SSE data.
// https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/core/streaming.ts#L56-L73
export const encodeOpenAISseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const payload = openaiInternalErrorPayload(toInternalDebugError(error));
  dump?.frame(eventFrame(payload));
  return sseFrame(JSON.stringify(payload));
};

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
): Stream<SseWritableFrame, HttpTransportFailure> =>
  transformStream<TEvent, OperationStreamError, Result<SseWritableFrame, HttpTransportFailure>, StageScope<GatewayServices>>(
    scope,
    stream,
    (reader, producer) =>
      (async function* () {
        const handlers = createHandlers(producer);
        const signal = producer.signal;
        let pending: Promise<IteratorResult<Result<TEvent, OperationStreamError>>> | null = null;
        let reachedNativeDone = false;

        try {
          while (true) {
            pending ??= reader.next();
            const raced = await waitForStreamStepOrKeepAlive(pending, signal);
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
              // Read to native `{ done: true }` so target metering and performance
              // settle synchronously before host teardown aborts the call scope.
              while (!(await reader.next()).done) { /* drain terminal tail */ }
              reachedNativeDone = true;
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
          if (!reachedNativeDone) {
            reader.discard();
          }
        }
      })(),
  );

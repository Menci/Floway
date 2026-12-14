import type { GatewayServices } from '../space.ts';
import {
  abortedOperationStreamReason,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
} from './errors.ts';
import { createStreamKeepAliveWaiter } from './keepalive.ts';
import {
  createStream,
  err,
  ok,
  type Result,
  type Scope,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  sseCommentFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  AbortedFailure,
  OperationStreamError,
} from '@floway-dev/upstream';

const DEFAULT_KEEP_ALIVE_FRAME: SseWritableFrame = sseCommentFrame('keepalive');

export interface SseStreamHandlers<TEvent> {
  readonly panicLogMessage: string;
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

export const frameSseStream = <TEvent>(
  scope: StageScope<GatewayServices>,
  stream: Stream<TEvent, OperationStreamError>,
  createHandlers: (producer: StageScope<GatewayServices>) => SseStreamHandlers<TEvent>,
): Stream<SseWritableFrame, AbortedFailure> =>
  createStream(
    scope,
    producer =>
      (async function* (): AsyncGenerator<Result<SseWritableFrame, AbortedFailure>> {
        const reader = producer.open(stream);
        const handlers = createHandlers(producer);
        const signal = producer.signal;

        try {
          for await (const item of reader) {
            if (signal.aborted) {
              yield err({ kind: 'aborted', reason: signal.reason });
              return;
            }

            if (!item.ok) {
              if (isAbortedOperationStreamError(item.error)) {
                const reason = abortedOperationStreamReason(item.error);
                yield err(reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason });
                return;
              }
              const streamError = operationStreamErrorToError(item.error);
              producer.services.dump?.failed(streamError);
              for (const frame of handlers.onError(streamError, producer)) {
                yield ok(frame);
              }
              return;
            }

            for (const frame of handlers.onEvent(item.value, producer)) {
              yield ok(frame);
            }
          }

          if (handlers.onEof !== undefined && !signal.aborted) {
            for (const frame of handlers.onEof(producer)) {
              yield ok(frame);
            }
          }
        } catch (panic) {
          if (!signal.aborted) {
            producer.log.error(handlers.panicLogMessage, panic);
            producer.services.dump?.failed(panic);
            for (const frame of handlers.onError(panic, producer)) {
              yield ok(frame);
            }
            return;
          }
          throw panic;
        } finally {
          reader.discard();
        }
      })(),
    { moveResources: [stream] },
  );

export const withSseKeepAlive = (
  scope: Scope,
  stream: Stream<SseWritableFrame, AbortedFailure>,
  keepAliveFrame: SseWritableFrame = DEFAULT_KEEP_ALIVE_FRAME,
  options: { readonly flushOnStart?: boolean } = {},
): Stream<SseWritableFrame, AbortedFailure> =>
  createStream(
    scope,
    producer =>
      (async function* (): AsyncGenerator<Result<SseWritableFrame, AbortedFailure>> {
        const reader = producer.open(stream);
        const signal = producer.signal;
        const keepAlive = createStreamKeepAliveWaiter<SseWritableFrame, AbortedFailure>(signal);
        let pending: Promise<IteratorResult<Result<SseWritableFrame, AbortedFailure>>> | null = null;

        try {
          if (options.flushOnStart === true) {
            if (signal.aborted) {
              yield err({ kind: 'aborted', reason: signal.reason });
              return;
            }
            yield ok(keepAliveFrame);
          }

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
              yield err({ kind: 'aborted', reason: signal.reason });
              return;
            }

            pending = null;
            const { step } = raced;
            if (step.done) return;

            yield step.value;
            if (!step.value.ok) return;
          }
        } finally {
          keepAlive.dispose();
          reader.discard();
        }
      })(),
    { moveResources: [stream] },
  );

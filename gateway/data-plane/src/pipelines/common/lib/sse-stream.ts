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
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  serializeSseFrame,
  sseCommentFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  AbortedFailure,
  OperationStreamError,
} from '@floway-dev/upstream';

const textEncoder = new TextEncoder();

// Standard SSE comment keep-alive frame for protocols whose clients ignore SSE
// comment lines (OpenAI Chat Completions, Completions, Images, Audio, and
// default Responses).
export const SSE_COMMENT_KEEP_ALIVE_FRAME: SseWritableFrame = sseCommentFrame('keepalive');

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

const abortedFailure = (signal: AbortSignal): AbortedFailure =>
  signal.reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason: signal.reason };

// Encodes a typed protocol event stream directly into wire UTF-8 SSE byte
// chunks with protocol-specified idle keep-alive frames and optional start-of-
// stream keep-alive flush for early-committed responses.
export const encodeSseByteStream = <TEvent>(
  scope: StageScope<GatewayServices>,
  stream: Stream<TEvent, OperationStreamError>,
  createHandlers: (producer: StageScope<GatewayServices>) => SseStreamHandlers<TEvent>,
  keepAliveFrame: SseWritableFrame,
  options: { readonly flushOnStart?: boolean } = {},
): Stream<Uint8Array, AbortedFailure> => {
  const keepAliveBytes = textEncoder.encode(serializeSseFrame(keepAliveFrame));

  return createStream(
    scope,
    producer =>
      (async function* (): AsyncGenerator<Result<Uint8Array, AbortedFailure>> {
        const reader = producer.open(stream);
        const handlers = createHandlers(producer);
        const signal = producer.signal;
        const keepAlive = createStreamKeepAliveWaiter<TEvent, OperationStreamError>(signal);
        let pending: Promise<IteratorResult<Result<TEvent, OperationStreamError>>> | null = null;

        const encodeFrames = (frames: readonly SseWritableFrame[]): Uint8Array[] => {
          const chunks: Uint8Array[] = [];
          for (const frame of frames) {
            const bytes = textEncoder.encode(serializeSseFrame(frame));
            if (bytes.byteLength > 0) chunks.push(bytes);
          }
          return chunks;
        };

        try {
          if (options.flushOnStart === true) {
            if (signal.aborted) {
              yield err(abortedFailure(signal));
              return;
            }
            if (keepAliveBytes.byteLength > 0) {
              yield ok(keepAliveBytes.slice());
            }
          }

          while (true) {
            pending ??= reader.next();
            const raced = await keepAlive.wait(pending);
            if (raced.kind === 'keepalive') {
              if (!signal.aborted && keepAliveBytes.byteLength > 0) {
                yield ok(keepAliveBytes.slice());
              }
              continue;
            }
            if (raced.kind === 'aborted') {
              void pending.catch(() => {});
              pending = null;
              yield err(abortedFailure(signal));
              return;
            }

            pending = null;
            const { step } = raced;
            if (step.done) break;

            if (signal.aborted) {
              yield err(abortedFailure(signal));
              return;
            }

            const item = step.value;
            if (!item.ok) {
              if (isAbortedOperationStreamError(item.error)) {
                const reason = abortedOperationStreamReason(item.error);
                yield err(reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason });
                return;
              }
              const streamError = operationStreamErrorToError(item.error);
              producer.services.dump?.failed(streamError);
              for (const chunk of encodeFrames(handlers.onError(streamError, producer))) {
                yield ok(chunk);
              }
              return;
            }

            for (const chunk of encodeFrames(handlers.onEvent(item.value, producer))) {
              yield ok(chunk);
            }
          }

          if (handlers.onEof !== undefined && !signal.aborted) {
            for (const chunk of encodeFrames(handlers.onEof(producer))) {
              yield ok(chunk);
            }
          }
        } catch (panic) {
          if (!signal.aborted) {
            producer.log.error(handlers.panicLogMessage, panic);
            producer.services.dump?.failed(panic);
            for (const chunk of encodeFrames(handlers.onError(panic, producer))) {
              yield ok(chunk);
            }
            return;
          }
          throw panic;
        } finally {
          keepAlive.dispose();
          reader.discard();
        }
      })(),
    { moveResources: [stream] },
  );
};

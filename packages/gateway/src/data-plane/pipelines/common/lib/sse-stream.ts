import {
  abortedOperationStreamReason,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  type RenderedHttpError,
} from './errors.ts';
import {
  createStreamKeepAliveWaiter,
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
} from './keepalive.ts';
import type { GatewayServices } from '../space.ts';
import {
  err,
  isStream,
  ok,
  streamFromCall,
  transformStream,
  type Err,
  type Result,
  type StageScope,
  type Stream,
  type StreamReader,
} from '@floway-dev/pipeline';
import {
  sseCommentFrame,
  type BufferedHttpBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  AbortedFailure,
  OperationError,
  OperationOk,
  OperationStreamError,
} from '@floway-dev/upstream';

export const COMMENT_KEEP_ALIVE: SseWritableFrame = sseCommentFrame('keepalive');

// Grace period before committing an early HTTP 200 SSE response. Fast local
// validation failures and fast upstream responses (including 4xx/5xx with
// headers like Retry-After) settle inside this window and preserve verbatim
// HTTP status and headers; only slow upstream TTFB crosses into early SSE.
export const EARLY_STREAM_GRACE_PERIOD_MS = 5_000;

export type SettledCallOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

export type TimedCallOutcome<T> =
  | { readonly kind: 'settled'; readonly outcome: SettledCallOutcome<T> }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'aborted' };

export const waitForCallOrTimeout = <T>(
  settledCall: Promise<SettledCallOutcome<T>>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<TimedCallOutcome<T>> => {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise(resolve => {
    let done = false;
    const finish = (result: TimedCallOutcome<T>): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: 'aborted' });
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    void settledCall.then(outcome => finish({ kind: 'settled', outcome }));
  });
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

async function* pumpSseStream<TEvent>(
  reader: StreamReader<TEvent, OperationStreamError>,
  producer: StageScope<GatewayServices>,
  handlers: SseStreamHandlers<TEvent>,
  onNativeDone: () => void,
): AsyncGenerator<Result<SseWritableFrame, AbortedFailure>> {
  const signal = producer.signal;
  const keepAlive = createStreamKeepAliveWaiter<TEvent, OperationStreamError>(signal);
  let pending: Promise<IteratorResult<Result<TEvent, OperationStreamError>>> | null = null;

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
        return;
      }

      pending = null;
      const { step } = raced;
      if (step.done) {
        onNativeDone();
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
          return;
        }
        const streamError = operationStreamErrorToError(item.error);
        producer.services.dump?.failed(streamError);
        for (const frame of handlers.onStreamError(streamError, producer)) {
          yield ok(frame);
        }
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
      return;
    }
    throw panic;
  } finally {
    keepAlive.dispose();
  }
}

export const wrapSseStream = <TEvent>(
  scope: StageScope<GatewayServices>,
  stream: Stream<TEvent, OperationStreamError>,
  createHandlers: (producer: StageScope<GatewayServices>) => SseStreamHandlers<TEvent>,
): Stream<SseWritableFrame, AbortedFailure> =>
  transformStream<TEvent, OperationStreamError, Result<SseWritableFrame, AbortedFailure>, StageScope<GatewayServices>>(
    scope,
    stream,
    (reader, producer) =>
      (async function* () {
        let reachedNativeDone = false;
        try {
          yield* pumpSseStream(reader, producer, createHandlers(producer), () => {
            reachedNativeDone = true;
          });
        } finally {
          if (!reachedNativeDone) reader.discard();
        }
      })(),
  );

export const wrapEarlySseStream = <
  TEvent,
  TResponse extends Result<OperationOk<any>, OperationError<any>>,
>(
  scope: StageScope<GatewayServices>,
  call: Promise<{ readonly response: TResponse }>,
  settledCall: Promise<SettledCallOutcome<{ readonly response: TResponse }>>,
  options: {
    readonly createHandlers: (producer: StageScope<GatewayServices>) => SseStreamHandlers<TEvent>;
    readonly renderError: (error: TResponse extends Err<infer E> ? E : never) => RenderedHttpError;
    readonly formatErrorFrames: (
      response: RenderedHttpError,
      dump: GatewayServices['dump'],
    ) => readonly SseWritableFrame[];
  },
): Stream<SseWritableFrame, AbortedFailure> =>
  streamFromCall<{ readonly response: TResponse }, Result<SseWritableFrame, AbortedFailure>, StageScope<GatewayServices>>(
    scope,
    call,
    (pendingCall, producer) =>
      (async function* () {
        const handlers = options.createHandlers(producer);
        const signal = producer.signal;
        let innerReader: StreamReader<TEvent, OperationStreamError> | null = null;
        let innerReachedNativeDone = false;

        try {
          if (signal.aborted) {
            yield err(signal.reason === undefined
              ? { kind: 'aborted' }
              : { kind: 'aborted', reason: signal.reason });
            return;
          }

          // Flush one keep-alive immediately on early HTTP 200 SSE commit.
          yield ok(handlers.keepAliveFrame);

          let outcome: SettledCallOutcome<{ readonly response: TResponse }>;
          while (true) {
            const waited = await waitForCallOrTimeout(
              settledCall,
              signal,
              DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
            );
            if (waited.kind === 'aborted') {
              yield err(signal.reason === undefined
                ? { kind: 'aborted' }
                : { kind: 'aborted', reason: signal.reason });
              return;
            }
            if (waited.kind === 'timeout') {
              yield ok(handlers.keepAliveFrame);
              continue;
            }
            outcome = waited.outcome;
            break;
          }

          if (!outcome.ok) {
            if (signal.aborted) {
              yield err(signal.reason === undefined
                ? { kind: 'aborted' }
                : { kind: 'aborted', reason: signal.reason });
              return;
            }
            producer.log.error(handlers.panicLogMessage, outcome.error);
            producer.services.dump?.failed(outcome.error);
            for (const frame of handlers.onPanic(outcome.error, producer)) {
              yield ok(frame);
            }
            return;
          }

          const res = outcome.value.response;
          if (!res.ok) {
            if (signal.aborted || res.error.kind === 'aborted') {
              yield err(signal.reason === undefined
                ? { kind: 'aborted' }
                : { kind: 'aborted', reason: signal.reason });
              return;
            }
            let rendered: RenderedHttpError;
            try {
              rendered = options.renderError(res.error as TResponse extends Err<infer E> ? E : never);
            } catch (transportPanic) {
              if (signal.aborted) {
                yield err(signal.reason === undefined
                  ? { kind: 'aborted' }
                  : { kind: 'aborted', reason: signal.reason });
                return;
              }
              producer.log.error(handlers.panicLogMessage, transportPanic);
              producer.services.dump?.failed(transportPanic);
              for (const frame of handlers.onPanic(transportPanic, producer)) {
                yield ok(frame);
              }
              return;
            }
            for (const frame of options.formatErrorFrames(rendered, producer.services.dump)) {
              yield ok(frame);
            }
            return;
          }

          const body = res.value.body;
          if (!isStream(body)) {
            const bufferedBody: BufferedHttpBody = typeof body === 'object'
              && body !== null
              && 'kind' in body
              && (body.kind === 'json' || body.kind === 'text' || body.kind === 'bytes' || body.kind === 'none')
              ? (body as BufferedHttpBody)
              : { kind: 'json', value: body };
            const syntheticError: RenderedHttpError = {
              head: res.value.head,
              body: bufferedBody,
            };
            for (const frame of options.formatErrorFrames(syntheticError, producer.services.dump)) {
              yield ok(frame);
            }
            return;
          }

          innerReader = producer.open(body as Stream<TEvent, OperationStreamError>);
          yield* pumpSseStream(innerReader, producer, handlers, () => {
            innerReachedNativeDone = true;
          });
        } finally {
          // Cancel the adopted call before discarding any open inner reader so
          // leaf I/O observes `signal.aborted === true` before drain runs.
          producer.cancel(pendingCall);
          if (innerReader !== null && !innerReachedNativeDone) {
            innerReader.discard();
          }
        }
      })(),
  );

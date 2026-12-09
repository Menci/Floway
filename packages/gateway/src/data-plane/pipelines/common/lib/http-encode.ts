import { filterResponseHeaders } from './errors.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../shared/sse.ts';
import type { DownstreamHttpResponseBody, GatewayServices } from '../space.ts';
import {
  carryResources,
  err,
  getHeader,
  ok,
  required,
  setHeader,
  transformStream,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Stream,
  type StreamScope,
} from '@floway-dev/pipeline';
import { isJsonMediaType, type SseWritableFrame } from '@floway-dev/protocols/common';
import {
  jsonUpstreamError,
  type HttpResponseHead,
  type StreamTransportError,
  type UpstreamError,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export const HTTP_PIPELINE_REQUEST = {
  'http.url': required,
  'http.method': required,
  'http.headers': required,
  'http.body': required,
} as const;

export const HTTP_PIPELINE_RESPONSE = {
  'http.head': required,
  'http.body': required,
} as const;

export const sseHttpBody = (
  stream: Stream<SseWritableFrame, StreamTransportError>,
): Extract<DownstreamHttpResponseBody, { readonly kind: 'sse' }> =>
  carryResources({ kind: 'sse' as const, stream }, stream);

export const localApiError = (status: number, message: string): UpstreamError =>
  jsonUpstreamError('rejected', status, { error: { message, type: 'api_error' } });

export const wrapNonJsonApiError = (text: string, status: number): Record<string, unknown> => ({
  error: {
    message: text.length > 0 ? text : `Upstream returned HTTP ${status}`,
    type: 'api_error',
  },
});

export const isAbortedUpstreamStreamError = (error: UpstreamStreamError): boolean =>
  error.kind === 'aborted'
  || (error.kind === 'transport' && error.error.kind === 'aborted');

const abortedUpstreamStreamReason = (error: UpstreamStreamError, signal: AbortSignal): unknown => {
  if (error.kind === 'aborted' && error.reason !== undefined) return error.reason;
  if (error.kind === 'transport' && error.error.kind === 'aborted' && error.error.reason !== undefined) {
    return error.error.reason;
  }
  return signal.aborted ? signal.reason : undefined;
};

export const upstreamStreamErrorToError = (error: UpstreamStreamError): Error => {
  switch (error.kind) {
  case 'aborted':
    return error.reason instanceof Error
      ? error.reason
      : new DOMException('Stream aborted', 'AbortError');
  case 'transport':
    if (error.error.kind === 'aborted') {
      return error.error.reason instanceof Error
        ? error.error.reason
        : new DOMException('Stream aborted', 'AbortError');
    }
    return error.error.cause instanceof Error
      ? error.error.cause
      : new Error(error.error.message);
  case 'parse':
    return error.cause instanceof Error
      ? new Error(error.message, { cause: error.cause })
      : new Error(error.message);
  case 'incomplete':
    return new Error(error.message);
  }
};

export const sseResponseHeaders = (head: Pick<HttpResponseHead, 'headers'> | null): HttpHeaders => setHeader(
  setHeader(
    filterResponseHeaders(head?.headers ?? [], { stripContentType: true }),
    'content-type',
    'text/event-stream; charset=utf-8',
  ),
  'cache-control',
  'no-cache',
);

export const jsonResponseHeaders = (head: HttpResponseHead | null): HttpHeaders => {
  const filtered = filterResponseHeaders(head?.headers ?? []);
  const contentType = getHeader(filtered, 'content-type') ?? null;
  return contentType !== null && isJsonMediaType(contentType)
    ? filtered
    : setHeader(filtered, 'content-type', 'application/json');
};

type NextStepRace<TEvent> =
  | { readonly kind: 'step'; readonly step: IteratorResult<Result<TEvent, UpstreamStreamError>> }
  | { readonly kind: 'keepalive' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'disposed' };

const waitForStepOrKeepAlive = <TEvent>(
  pending: Promise<IteratorResult<Result<TEvent, UpstreamStreamError>>>,
  signal: AbortSignal,
  disposeSignal: AbortSignal,
): Promise<NextStepRace<TEvent>> => new Promise((resolve, reject) => {
  if (disposeSignal.aborted) {
    resolve({ kind: 'disposed' });
    return;
  }
  if (signal.aborted) {
    resolve({ kind: 'aborted' });
    return;
  }

  let settled = false;

  const cleanup = (): void => {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    disposeSignal.removeEventListener('abort', onDispose);
  };

  const onDispose = (): void => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve({ kind: 'disposed' });
  };

  const onAbort = (): void => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve({ kind: 'aborted' });
  };

  disposeSignal.addEventListener('abort', onDispose, { once: true });
  signal.addEventListener('abort', onAbort, { once: true });

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve({ kind: 'keepalive' });
  }, DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);

  pending.then(
    step => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ kind: 'step', step });
    },
    error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    },
  );
});

export interface SseStreamHandlers<TEvent> {
  readonly keepAliveFrame: SseWritableFrame;
  readonly panicLogMessage: string;
  readonly onEvent: (
    event: TEvent,
    producer: StreamScope<GatewayServices>,
  ) => readonly SseWritableFrame[];
  readonly onEof?: (producer: StreamScope<GatewayServices>) => readonly SseWritableFrame[];
  readonly onStreamError: (
    error: Error,
    producer: StreamScope<GatewayServices>,
  ) => readonly SseWritableFrame[];
  readonly onPanic: (
    panic: unknown,
    producer: StreamScope<GatewayServices>,
  ) => readonly SseWritableFrame[];
}

export const wrapSseStream = <TEvent>(
  scope: StageScope<GatewayServices>,
  stream: Stream<TEvent, UpstreamStreamError>,
  createHandlers: (producer: StreamScope<GatewayServices>) => SseStreamHandlers<TEvent>,
): Stream<SseWritableFrame, StreamTransportError> =>
  transformStream<TEvent, UpstreamStreamError, Result<SseWritableFrame, StreamTransportError>, StageScope<GatewayServices>>(
    scope,
    stream,
    (reader, producer) =>
      (async function* () {
        const handlers = createHandlers(producer);
        const signal = producer.signal;
        const disposeSignal = producer.disposeSignal;
        let pending: Promise<IteratorResult<Result<TEvent, UpstreamStreamError>>> | null = null;
        let reachedNativeDone = false;

        try {
          while (true) {
            if (disposeSignal.aborted) return;
            pending ??= reader.next();
            const raced = await waitForStepOrKeepAlive(pending, signal, disposeSignal);
            if (raced.kind === 'disposed') {
              void pending.catch(() => {});
              pending = null;
              return;
            }
            if (raced.kind === 'keepalive') {
              if (!signal.aborted && !disposeSignal.aborted) yield ok(handlers.keepAliveFrame);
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
              if (disposeSignal.aborted) return;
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
              if (disposeSignal.aborted) return;
              if (signal.aborted || isAbortedUpstreamStreamError(item.error)) {
                const reason = abortedUpstreamStreamReason(item.error, signal);
                yield err(reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason });
                reader.discard();
                return;
              }
              const streamError = upstreamStreamErrorToError(item.error);
              producer.services.dump?.failed(streamError);
              for (const frame of handlers.onStreamError(streamError, producer)) {
                yield ok(frame);
              }
              // Read to native `{ done: true }` so egress metering and performance
              // settle cleanly before host teardown aborts the call scope.
              while (!disposeSignal.aborted && !(await reader.next()).done) { /* drain terminal tail */ }
              if (disposeSignal.aborted) return;
              reachedNativeDone = true;
              return;
            }

            for (const frame of handlers.onEvent(item.value, producer)) {
              yield ok(frame);
            }
          }
        } catch (panic) {
          if (pending !== null) void pending.catch(() => {});
          if (disposeSignal.aborted) {
            reader.discard();
            return;
          }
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

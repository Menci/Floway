import { filterResponseHeaders, protocolErrorResponse } from './errors.ts';
import { toInternalDebugError } from '../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import type { GatewayServices, InboundHttpResponse } from '../space.ts';
import {
  err,
  getHeader,
  ok,
  setHeader,
  transformStream,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonMediaType,
  openaiErrorBody,
  sseFrame,
  type BufferedHttpBody,
  type OpenAIErrorBody,
  type OpenAIErrorExtra,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  sseHttpBody,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationErrorResponse,
  type OperationStreamError,
} from '@floway-dev/upstream';

export const DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS = 15_000;

export { sseHttpBody };

export const jsonHttpBody = (
  value: unknown,
): Extract<BufferedHttpBody, { readonly kind: 'json' }> => ({
  kind: 'json',
  value,
});

export const jsonErrorHttpResponse = (
  status: number,
  value: unknown,
): InboundHttpResponse => ({
  'inbound.http.head': {
    status,
    headers: [['content-type', 'application/json']],
  },
  'inbound.http.body': jsonHttpBody(value),
});

export const localApiError = (
  status: number,
  message: string,
  extra?: OpenAIErrorExtra,
): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(status, openaiErrorBody(message, 'api_error', extra));

export const wrapNonJsonApiError = (text: string, status: number): OpenAIErrorBody => ({
  error: {
    message: text.length > 0 ? text : `Upstream returned HTTP ${status}`,
    type: 'api_error',
  },
});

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

export const isAbortedOperationStreamError = (error: OperationStreamError): boolean =>
  error.kind === 'aborted'
  || (error.kind === 'transport' && error.error.kind === 'aborted');

const abortedOperationStreamReason = (error: OperationStreamError, signal: AbortSignal): unknown => {
  if (error.kind === 'aborted' && error.reason !== undefined) return error.reason;
  if (error.kind === 'transport' && error.error.kind === 'aborted' && error.error.reason !== undefined) {
    return error.error.reason;
  }
  return signal.aborted ? signal.reason : undefined;
};

export const operationStreamErrorToError = (error: OperationStreamError): Error => {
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
    return error.error.error;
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

export type StreamStepOrKeepAlive<TEvent, TError = OperationStreamError> =
  | { readonly kind: 'step'; readonly step: IteratorResult<Result<TEvent, TError>> }
  | { readonly kind: 'keepalive' }
  | { readonly kind: 'aborted' };

export const waitForStreamStepOrKeepAlive = <TEvent, TError = OperationStreamError>(
  pending: Promise<IteratorResult<Result<TEvent, TError>>>,
  signal: AbortSignal,
  intervalMs = DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
): Promise<StreamStepOrKeepAlive<TEvent, TError>> => new Promise((resolve, reject) => {
  if (signal.aborted) {
    resolve({ kind: 'aborted' });
    return;
  }

  let settled = false;

  const cleanup = (): void => {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  };

  const onAbort = (): void => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve({ kind: 'aborted' });
  };

  signal.addEventListener('abort', onAbort, { once: true });

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve({ kind: 'keepalive' });
  }, intervalMs);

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

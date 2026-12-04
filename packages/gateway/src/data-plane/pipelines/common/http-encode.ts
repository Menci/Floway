import { filterResponseHeaders, renderUpstreamErrorResponse } from './errors.ts';
import {
  defineGatewayOpFacts,
  type GatewayOpRequestFacts,
  type GatewayOpResponseFacts,
  type GatewayServices,
  type HttpResponseStreamError,
} from './facts.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../shared/sse.ts';
import {
  err,
  getHeader,
  ok,
  required,
  setHeader,
  unwrapSecret,
  type HttpHeaders,
  type ManagedStream,
  type ProducerScope,
  type Result,
  type Stage,
  type StageScope,
  type StreamCursor,
} from '@floway-dev/pipeline';
import { isJsonMediaType } from '@floway-dev/protocols/common';
import {
  encodeJsonBody,
  jsonProtocolError,
  type HttpResponseFact,
  type ProtocolError,
  type UpstreamOp,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export const HTTP_PIPELINE_ENTRY = {
  'http.url': required,
  'http.method': required,
  'http.headers': required,
  'http.body': required,
} as const;

export const HTTP_PIPELINE_EXIT = {
  'http.status': required,
  'http.headers': required,
  'http.body': required,
} as const;

export const localApiError = (status: number, message: string): ProtocolError =>
  jsonProtocolError(status, { error: { message, type: 'api_error' } }, 'local');

export const wrapNonJsonApiError = (text: string, status: number): Record<string, unknown> => ({
  error: {
    message: text.length > 0 ? text : `Upstream returned HTTP ${status}`,
    type: 'api_error',
  },
});

export const isAbortedUpstreamStreamError = (error: UpstreamStreamError): boolean =>
  error.kind === 'aborted'
  || (error.kind === 'transport' && error.error.kind === 'aborted');

export const abortedUpstreamStreamReason = (error: UpstreamStreamError, signal: AbortSignal): unknown => {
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

export const sseResponseHeaders = (http: Pick<HttpResponseFact, 'headers'> | null): HttpHeaders => setHeader(
  setHeader(
    filterResponseHeaders(http?.headers ?? [], { stripContentType: true }),
    'content-type',
    'text/event-stream; charset=utf-8',
  ),
  'cache-control',
  'no-cache',
);

export const jsonResponseHeaders = (http: HttpResponseFact | null): HttpHeaders => {
  const filtered = filterResponseHeaders(http?.headers ?? []);
  const rawContentType = getHeader(filtered, 'content-type');
  const contentType = rawContentType === undefined ? null : unwrapSecret(rawContentType);
  return contentType !== null && isJsonMediaType(contentType)
    ? filtered
    : setHeader(filtered, 'content-type', 'application/json');
};

type NextStepRace<TEvent> =
  | { readonly kind: 'step'; readonly step: IteratorResult<Result<TEvent, UpstreamStreamError>> }
  | { readonly kind: 'keepalive' }
  | { readonly kind: 'aborted' };

const waitForStepOrKeepAlive = <TEvent>(
  pending: Promise<IteratorResult<Result<TEvent, UpstreamStreamError>>>,
  signal: AbortSignal,
  keepAliveIntervalMs: number,
): Promise<NextStepRace<TEvent>> => new Promise((resolve, reject) => {
  if (signal.aborted) {
    resolve({ kind: 'aborted' });
    return;
  }

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  };

  const onAbort = (): void => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve({ kind: 'aborted' });
  };

  signal.addEventListener('abort', onAbort, { once: true });

  if (keepAliveIntervalMs > 0) {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ kind: 'keepalive' });
    }, keepAliveIntervalMs);
  }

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

export interface SseByteStreamHandlers<TEvent> {
  readonly keepAliveBytes: Uint8Array;
  readonly keepAliveIntervalMs?: number;
  readonly panicLogMessage: string;
  readonly onEvent: (
    event: TEvent,
    producer: ProducerScope<GatewayServices>,
  ) => readonly Uint8Array[];
  readonly onEof?: (producer: ProducerScope<GatewayServices>) => readonly Uint8Array[];
  readonly onStreamError: (
    error: Error,
    producer: ProducerScope<GatewayServices>,
  ) => readonly Uint8Array[];
  readonly onPanic: (
    panic: unknown,
    producer: ProducerScope<GatewayServices>,
  ) => readonly Uint8Array[];
}

export const wrapSseByteStream = <TEvent>(
  scope: StageScope<GatewayServices>,
  stream: ManagedStream<TEvent, UpstreamStreamError>,
  createHandlers: (producer: ProducerScope<GatewayServices>) => SseByteStreamHandlers<TEvent>,
): ManagedStream<Uint8Array, HttpResponseStreamError> =>
  scope.wrapStream<TEvent, UpstreamStreamError, Result<Uint8Array, HttpResponseStreamError>>(
    stream,
    (cursor: StreamCursor<TEvent, UpstreamStreamError>, producer: ProducerScope<GatewayServices>) =>
      (async function* () {
        const handlers = createHandlers(producer);
        const keepAliveIntervalMs = handlers.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;
        const signal = producer.signal;
        let pending: Promise<IteratorResult<Result<TEvent, UpstreamStreamError>>> | null = null;
        let reachedNativeDone = false;

        try {
          while (true) {
            pending ??= cursor.next();
            const raced = await waitForStepOrKeepAlive(pending, signal, keepAliveIntervalMs);
            if (raced.kind === 'keepalive') {
              if (!signal.aborted) yield ok(handlers.keepAliveBytes);
              continue;
            }
            if (raced.kind === 'aborted') {
              void pending.catch(() => {});
              pending = null;
              yield err(signal.reason === undefined
                ? { kind: 'aborted' }
                : { kind: 'aborted', reason: signal.reason });
              cursor.discard();
              return;
            }

            pending = null;
            const { step } = raced;
            if (step.done) {
              reachedNativeDone = true;
              if (handlers.onEof !== undefined && !signal.aborted) {
                for (const chunk of handlers.onEof(producer)) {
                  yield ok(chunk);
                }
              }
              return;
            }

            const item = step.value;
            if (!item.ok) {
              if (signal.aborted || isAbortedUpstreamStreamError(item.error)) {
                const reason = abortedUpstreamStreamReason(item.error, signal);
                yield err(reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason });
                cursor.discard();
                return;
              }
              const streamError = upstreamStreamErrorToError(item.error);
              producer.services.dump?.failed(streamError);
              for (const chunk of handlers.onStreamError(streamError, producer)) {
                yield ok(chunk);
              }
              // Read to native `{ done: true }` so egress metering and performance
              // settle cleanly before host teardown aborts the call scope.
              while (!(await cursor.next()).done) { /* drain terminal tail */ }
              reachedNativeDone = true;
              return;
            }

            for (const chunk of handlers.onEvent(item.value, producer)) {
              yield ok(chunk);
            }
          }
        } catch (panic) {
          if (pending !== null) void pending.catch(() => {});
          if (!signal.aborted) {
            producer.log.error(handlers.panicLogMessage, { error: panic });
            producer.services.dump?.failed(panic);
            for (const chunk of handlers.onPanic(panic, producer)) {
              yield ok(chunk);
            }
            cursor.discard();
            return;
          }
          cursor.discard();
          throw panic;
        } finally {
          if (!reachedNativeDone) {
            cursor.discard();
          }
        }
      })(),
  );

export interface CreateEncodeScalarHttpStageOptions {
  readonly name: string;
  readonly bodyEncoding: 'json' | 'bytes';
  readonly wrapNonJson?: (text: string, status: number) => Record<string, unknown>;
}

export const createEncodeScalarHttpStage = <Op extends UpstreamOp>(
  options: CreateEncodeScalarHttpStageOptions,
): Stage<GatewayOpRequestFacts<Op>, GatewayOpResponseFacts<Op>, GatewayServices, 'through'> => {
  const space = defineGatewayOpFacts<Op>();
  const wrapNonJson = options.wrapNonJson ?? wrapNonJsonApiError;

  return space.defineStage({
    name: options.name,
    through: {
      response: {
        needs: {
          http: required,
          outcome: required,
        },
        consumes: ['http', 'outcome'],
        provides: {
          'http.status': required,
          'http.headers': required,
          'http.body': required,
        },
      },
    },
    execute: async (facts, scope) => {
      const answer = await scope.next(facts);
      const { http, outcome, ...rest } = answer;

      if (outcome.kind === 'error') {
        const rendered = renderUpstreamErrorResponse(outcome.error, {
          http,
          wrapNonJson,
        });
        return {
          ...rest,
          'http.status': rendered.status,
          'http.headers': rendered.headers,
          'http.body': rendered.body,
        };
      }

      if (outcome.kind !== 'result') {
        throw new Error(`${options.name}: expected scalar result outcome`);
      }

      const body = options.bodyEncoding === 'bytes'
        ? (outcome.value as Uint8Array)
        : encodeJsonBody(outcome.value);

      return {
        ...rest,
        'http.status': http?.status ?? 200,
        'http.headers': jsonResponseHeaders(http),
        'http.body': body,
      };
    },
  });
};

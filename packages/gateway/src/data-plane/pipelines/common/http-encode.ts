import { filterResponseHeaders, renderUpstreamErrorResponse } from './errors.ts';
import {
  gatewayHttpSpace,
  type GatewayHttpEdgeRequest,
  type GatewayHttpEdgeResponse,
  type GatewayServices,
} from './space.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../shared/sse.ts';
import {
  err,
  getHeader,
  isStream,
  ok,
  required,
  setHeader,
  transformStream,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Step,
  type Stream,
  type StreamReader,
} from '@floway-dev/pipeline';
import { isJsonMediaType, type SseWritableFrame } from '@floway-dev/protocols/common';
import {
  jsonProtocolError,
  type DownstreamHttpResponseBody,
  type HttpResponseHead,
  type HttpTransportError,
  type ProtocolError,
  type UpstreamOp,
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

export interface SseStreamHandlers<TEvent> {
  readonly keepAliveFrame: SseWritableFrame;
  readonly keepAliveIntervalMs?: number;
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
  stream: Stream<TEvent, UpstreamStreamError>,
  createHandlers: (producer: StageScope<GatewayServices>) => SseStreamHandlers<TEvent>,
): Stream<SseWritableFrame, HttpTransportError> =>
  transformStream<TEvent, UpstreamStreamError, Result<SseWritableFrame, HttpTransportError>, StageScope<GatewayServices>>(
    scope,
    stream,
    (reader: StreamReader<TEvent, UpstreamStreamError>, producer: StageScope<GatewayServices>) =>
      (async function* () {
        const handlers = createHandlers(producer);
        const keepAliveIntervalMs = handlers.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;
        const signal = producer.signal;
        let pending: Promise<IteratorResult<Result<TEvent, UpstreamStreamError>>> | null = null;
        let reachedNativeDone = false;

        try {
          while (true) {
            pending ??= reader.next();
            const raced = await waitForStepOrKeepAlive(pending, signal, keepAliveIntervalMs);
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

export interface CreateEncodeScalarHttpStageOptions {
  readonly name: string;
  readonly bodyEncoding: 'json' | 'buffered';
  readonly wrapNonJson?: (text: string, status: number) => Record<string, unknown>;
}

export const createEncodeScalarHttpStage = <Op extends UpstreamOp>(
  op: Op,
  options: CreateEncodeScalarHttpStageOptions,
): Step<GatewayHttpEdgeRequest<Op>, GatewayHttpEdgeResponse<Op>, GatewayServices> => {
  const space = gatewayHttpSpace(op);
  const wrapNonJson = options.wrapNonJson ?? wrapNonJsonApiError;

  return space.stage.step({
    name: options.name,
    response: {
      needs: {
        'upstream.head': required,
        response: required,
      },
      consumes: ['upstream.head', 'response'],
      provides: {
        'http.head': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'upstream.head': upstreamHead, response, ...rest } = res;

      if (!response.ok) {
        const rendered = renderUpstreamErrorResponse(response.error, {
          head: upstreamHead,
          wrapNonJson,
        });
        return {
          ...rest,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      if (isStream(response.value)) {
        throw new Error(`${options.name}: expected scalar response`);
      }

      if (options.bodyEncoding === 'buffered') {
        const body = response.value as Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>;
        return {
          ...rest,
          'http.head': {
            status: upstreamHead?.status ?? 200,
            headers: body.kind === 'json'
              ? jsonResponseHeaders(upstreamHead)
              : filterResponseHeaders(upstreamHead?.headers ?? []),
          },
          'http.body': body,
        };
      }

      return {
        ...rest,
        'http.head': {
          status: upstreamHead?.status ?? 200,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'http.body': { kind: 'json', value: response.value },
      };
    },
  });
};

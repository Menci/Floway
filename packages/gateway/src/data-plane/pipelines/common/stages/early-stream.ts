import type { RenderedHttpError } from '../lib/errors.ts';
import { inboundHttpResponseValue, sseResponseHeaders } from '../lib/http-response.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../lib/keepalive.ts';
import type {
  GatewayServices,
  InboundHttpResponse,
  InboundHttpResponseValue,
} from '../space.ts';
import {
  createStream,
  defineStep,
  err,
  ok,
  required,
  service,
  setHeader,
  type HttpHeaders,
  type Result,
  type StageScope,
  type StreamReader,
} from '@floway-dev/pipeline';
import {
  isEarlyStreamResponseEnabled,
  type SseWritableFrame,
  type StreamingHttpProtocol,
} from '@floway-dev/protocols/common';
import type { AbortedFailure } from '@floway-dev/upstream';

// Grace period before committing an early HTTP 200 SSE response. Fast local
// validation failures and fast upstream responses (including 4xx/5xx with
// headers like Retry-After) settle inside this window and preserve verbatim
// HTTP status and headers; only slow upstream TTFB crosses into early SSE.
export const EARLY_STREAM_GRACE_PERIOD_MS = 5_000;

type SettledCallOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

type TimedCallOutcome<T> =
  | { readonly kind: 'settled'; readonly outcome: SettledCallOutcome<T> }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'aborted' };

const waitForCallOrTimeout = <T>(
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

const abortedResult = (signal: AbortSignal): Result<SseWritableFrame, AbortedFailure> =>
  err(signal.reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason: signal.reason });

export interface EarlyStreamStageOptions<ConsumeStream extends boolean = false> {
  readonly name: string;
  readonly protocol: StreamingHttpProtocol;
  readonly consumeStream?: ConsumeStream;
  readonly sseHeaders?: () => HttpHeaders;
  readonly keepAliveFrame: (producer: StageScope<GatewayServices>) => SseWritableFrame;
  readonly formatErrorFrames: (
    response: RenderedHttpError,
    dump: GatewayServices['dump'],
  ) => readonly SseWritableFrame[];
  readonly onPanic: (
    panic: unknown,
    producer: StageScope<GatewayServices>,
  ) => readonly SseWritableFrame[];
  readonly panicLogMessage: string;
}

const defaultSseHeaders = (): HttpHeaders => sseResponseHeaders({ headers: [] });

// Sits between `parse-http` and `encode-http` on streaming HTTP entries so
// response commit timing stays orthogonal to protocol encoding. Within the
// grace period, downstream `inbound.http.response` values and panics pass
// through verbatim; past it, this stage commits HTTP 200 SSE immediately,
// adopts the pending `encode-http` call via `createStream({ moveCalls })`,
// forwards `body.stream` when downstream succeeds with SSE, and translates
// late buffered errors or panics into protocol-native SSE error frames.
export const createEarlyStreamHttpStage = <const ConsumeStream extends boolean = false>(
  options: EarlyStreamStageOptions<ConsumeStream>,
) => {
  const buildSseHeaders = options.sseHeaders ?? defaultSseHeaders;
  const consumes = (options.consumeStream === true
    ? ['stream']
    : []) as unknown as (ConsumeStream extends true ? readonly ['stream'] : readonly []);

  const finishExecute = async <TRes extends InboundHttpResponse>(
    call: Promise<TRes>,
    scope: StageScope<GatewayServices>,
  ): Promise<TRes | InboundHttpResponse> => {
    const settledCall: Promise<SettledCallOutcome<TRes>> = call.then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    const grace = await waitForCallOrTimeout(settledCall, scope.signal, EARLY_STREAM_GRACE_PERIOD_MS);
    if (grace.kind === 'aborted') {
      scope.cancel(call);
      return {
        'inbound.http.response': {
          head: { status: 499, headers: [] },
          body: { kind: 'none' },
        },
      };
    }
    if (grace.kind === 'settled') {
      if (!grace.outcome.ok) throw grace.outcome.error;
      return grace.outcome.value;
    }

    const headers = setHeader(buildSseHeaders(), 'x-accel-buffering', 'no');
    const stream = createStream(
      scope,
      producer =>
        (async function* (): AsyncGenerator<Result<SseWritableFrame, AbortedFailure>> {
          const signal = producer.signal;
          const keepAliveFrame = options.keepAliveFrame(producer);
          let innerReader: StreamReader<SseWritableFrame, AbortedFailure> | null = null;
          let innerReachedNativeDone = false;

          try {
            if (signal.aborted) {
              yield abortedResult(signal);
              return;
            }

            // Flush one keep-alive immediately on early HTTP 200 SSE commit.
            yield ok(keepAliveFrame);

            let outcome: SettledCallOutcome<TRes>;
            while (true) {
              const waited = await waitForCallOrTimeout(
                settledCall,
                signal,
                DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
              );
              if (waited.kind === 'aborted') {
                yield abortedResult(signal);
                return;
              }
              if (waited.kind === 'timeout') {
                yield ok(keepAliveFrame);
                continue;
              }
              outcome = waited.outcome;
              break;
            }

            if (!outcome.ok) {
              if (signal.aborted) {
                yield abortedResult(signal);
                return;
              }
              producer.log.error(options.panicLogMessage, outcome.error);
              producer.services.dump?.failed(outcome.error);
              for (const frame of options.onPanic(outcome.error, producer)) {
                yield ok(frame);
              }
              return;
            }

            const res = outcome.value['inbound.http.response'];
            if (res.body.kind !== 'sse') {
              if (
                signal.aborted
                || (res.head.status === 499 && res.body.kind === 'none' && res.head.headers.length === 0)
              ) {
                yield abortedResult(signal);
                return;
              }
              for (const frame of options.formatErrorFrames(
                { head: res.head, body: res.body },
                producer.services.dump,
              )) {
                yield ok(frame);
              }
              return;
            }

            innerReader = producer.open(res.body.stream);
            for await (const item of innerReader) {
              yield item;
              if (!item.ok) {
                return;
              }
            }
            innerReachedNativeDone = true;
          } finally {
            // Cancel the adopted call before discarding any open inner reader so
            // leaf I/O observes `signal.aborted === true` before drain runs.
            producer.cancel(call);
            if (innerReader !== null && !innerReachedNativeDone) {
              innerReader.discard();
            }
          }
        })(),
      { moveCalls: [call] },
    );

    return {
      'inbound.http.response': inboundHttpResponseValue(
        { status: 200, headers },
        { kind: 'sse', stream },
      ),
    };
  };

  return defineStep({
    name: options.name,
    services: service<GatewayServices>(),
    request: {
      needs: { stream: required<boolean>() },
      consumes,
    },
    response: {
      needs: {
        'inbound.http.response': required<InboundHttpResponseValue>(),
      },
      consumes: ['inbound.http.response'],
      provides: {
        'inbound.http.response': required<InboundHttpResponseValue>(),
      },
    },
    shortCircuit: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
    // Synchronous trampoline drops `req` and `nextReq` from the stack before
    // any await so multi-MB request payloads stay eligible for GC during slow
    // upstream TTFB and streaming.
    execute: (req, scope) => {
      const wantsStream = req.stream;
      const nextReq = options.consumeStream === true
        ? (() => {
            const { stream: _stream, ...rest } = req as Record<string, unknown>;
            return rest;
          })()
        : req;
      const call = scope.next(nextReq as Parameters<typeof scope.next>[0]);
      if (!wantsStream || !isEarlyStreamResponseEnabled(scope.services.auth.clientSettings, options.protocol)) {
        return call;
      }
      return finishExecute(call, scope);
    },
  });
};

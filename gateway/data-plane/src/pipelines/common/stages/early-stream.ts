import type { HttpOperationError } from '../lib/errors.ts';
import type {
  GatewayServices,
  InboundProtocolResponse,
} from '../space.ts';
import type { StreamingHttpProtocol } from '@floway-dev/gateway-contracts';
import {
  carryResources,
  createStream,
  defineStep,
  err,
  isStream,
  ok,
  optional,
  required,
  service,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  type OperationError,
  type OperationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type ProtocolStreamEvent,
} from '@floway-dev/upstream';

// Grace period before committing an early HTTP 200 SSE response. Fast local
// validation failures and fast upstream responses (including 4xx/5xx with
// headers like Retry-After) settle inside this window and preserve verbatim
// HTTP status and headers; only slow upstream TTFB crosses into early SSE.
export const EARLY_STREAM_GRACE_PERIOD_MS = 5_000;

export interface EarlyStreamStageOptions<TEvent> {
  readonly toErrorEvent: (error: HttpOperationError) => TEvent;
}

type TimedCallOutcome<T> =
  | { readonly kind: 'settled'; readonly outcome: Result<T, unknown> }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'aborted' };

const waitForCallOrTimeout = <T>(
  settledCall: Promise<Result<T, unknown>>,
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

type SettledOrAborted<T> =
  | { readonly kind: 'settled'; readonly outcome: Result<T, unknown> }
  | { readonly kind: 'aborted' };

const waitForCallOrAbort = <T>(
  settledCall: Promise<Result<T, unknown>>,
  signal: AbortSignal,
): Promise<SettledOrAborted<T>> => {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise(resolve => {
    let done = false;
    const finish = (result: SettledOrAborted<T>): void => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
    void settledCall.then(outcome => finish({ kind: 'settled', outcome }));
  });
};

const abortedOperationError = (signal: AbortSignal): OperationError<never> =>
  signal.reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason: signal.reason };

const abortedStreamError = (signal: AbortSignal): OperationStreamError =>
  signal.reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason: signal.reason };

// Races a downstream protocol response against the grace period. When slow TTFB
// elapses, returns an early `Stream<TEvent, OperationStreamError>` with moved
// call custody so `encodeProtocolResponseStage` owns protocol headers,
// keep-alive framing, mid-stream error encoding, and dump recording, while
// `encodeHttpStage` flushes the prelude keep-alive and disables proxy buffering.
const createEarlyStreamRunner = <TEvent>(
  protocol: StreamingHttpProtocol,
  options: EarlyStreamStageOptions<TEvent>,
) =>
  async <TRes>(
    call: Promise<TRes>,
    scope: StageScope<GatewayServices>,
    extractResponse: (res: TRes) => Result<OperationOk<unknown>, OperationError<unknown>>,
  ): Promise<
    | { readonly kind: 'passthrough'; readonly value: TRes }
    | { readonly kind: 'aborted'; readonly response: Result<never, OperationError<never>> }
    | {
      readonly kind: 'committed';
      readonly response: Result<OperationOk<Stream<TEvent, OperationStreamError>>, OperationError<never>>;
    }
  > => {
    const settledCall: Promise<Result<TRes, unknown>> = call.then(ok, err);
    const grace = await waitForCallOrTimeout(settledCall, scope.signal, EARLY_STREAM_GRACE_PERIOD_MS);
    if (grace.kind === 'aborted') {
      scope.cancel(call);
      return { kind: 'aborted', response: err(abortedOperationError(scope.signal)) };
    }
    if (grace.kind === 'settled') {
      if (!grace.outcome.ok) throw grace.outcome.error;
      return { kind: 'passthrough', value: grace.outcome.value };
    }

    const stream = createStream(
      scope,
      producer =>
        (async function* (): AsyncGenerator<Result<TEvent, OperationStreamError>> {
          const signal = producer.signal;

          try {
            if (signal.aborted) {
              yield err(abortedStreamError(signal));
              return;
            }

            const waited = await waitForCallOrAbort(settledCall, signal);
            if (waited.kind === 'aborted') {
              yield err(abortedStreamError(signal));
              return;
            }

            const { outcome } = waited;
            if (!outcome.ok) {
              if (signal.aborted) {
                yield err(abortedStreamError(signal));
                return;
              }
              throw outcome.error;
            }

            const result = extractResponse(outcome.value);
            if (!result.ok) {
              const opError = result.error;
              if (opError.kind === 'aborted' || signal.aborted) {
                yield err(
                  opError.kind === 'aborted'
                    ? (opError.reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason: opError.reason })
                    : abortedStreamError(signal),
                );
                return;
              }
              if (opError.kind === 'transport') {
                yield err({
                  kind: 'transport',
                  error: { kind: 'transport', error: opError.error },
                });
                return;
              }
              yield ok(options.toErrorEvent(opError));
              return;
            }

            const { body } = result.value;
            if (!isStream(body)) {
              throw new Error(`Expected streaming response after early-stream commit for ${protocol}`);
            }

            const reader = producer.open(body as Stream<TEvent, OperationStreamError>);
            try {
              for await (const item of reader) {
                yield item;
                if (!item.ok) {
                  return;
                }
              }
            } finally {
              reader.discard();
            }
          } finally {
            producer.cancel(call);
          }
        })(),
      { moveCalls: [call] },
    );

    return {
      kind: 'committed',
      response: carryResources(
        ok({ head: { status: 200, headers: [['content-type', 'text/event-stream']] }, body: stream }),
        stream,
      ),
    };
  };

export const createEarlyStreamStage = <Op extends StreamingHttpProtocol>(
  protocol: Op,
  options: EarlyStreamStageOptions<ProtocolStreamEvent<Op>>,
) => {
  const run = createEarlyStreamRunner(protocol, options);

  const finishExecute = async <TRes extends { readonly response: ProtocolOperationResult<Op> }>(
    call: Promise<TRes>,
    scope: StageScope<GatewayServices>,
  ): Promise<
    | TRes
    | {
      readonly response: ProtocolOperationResult<Op>;
      readonly 'inbound.http.earlyStreamCommitted'?: boolean;
    }
  > => {
    const outcome = await run(call, scope, res => res.response);
    if (outcome.kind === 'passthrough') return outcome.value;
    if (outcome.kind === 'aborted') return { response: outcome.response };
    return {
      response: outcome.response as ProtocolOperationResult<Op>,
      'inbound.http.earlyStreamCommitted': true,
    };
  };

  return defineStep({
    name: `gateway:${PROTOCOL_OPS[protocol].slug}:early-stream`,
    services: service<GatewayServices>(),
    request: {
      needs: { stream: required<boolean>() },
      consumes: ['stream'],
    },
    response: {
      needs: {
        response: required<ProtocolOperationResult<Op>>(),
      },
      consumes: ['response'],
      provides: {
        response: required<ProtocolOperationResult<Op>>(),
        'inbound.http.earlyStreamCommitted': optional<boolean>(),
      },
    },
    shortCircuit: {
      response: required<ProtocolOperationResult<Op>>(),
      'inbound.http.earlyStreamCommitted': optional<boolean>(),
    },
    // Synchronous trampoline drops `req` from the stack before any await so
    // multi-MB request payloads stay eligible for GC during slow upstream
    // TTFB and streaming.
    execute: (req, scope) => {
      const { stream: wantsStream, ...nextReq } = req;
      const call = scope.next(nextReq);
      if (!wantsStream || !scope.services.auth.clientSettings.earlyStreamResponse.byProtocol[protocol].value) {
        return call;
      }
      return finishExecute(call, scope);
    },
  });
};

export const createInboundEarlyStreamStage = <Op extends StreamingHttpProtocol>(
  protocol: Op,
  options: EarlyStreamStageOptions<ProtocolStreamEvent<Op>>,
) => {
  const run = createEarlyStreamRunner(protocol, options);

  const finishExecute = async <TRes extends { readonly 'inbound.response': InboundProtocolResponse }>(
    call: Promise<TRes>,
    scope: StageScope<GatewayServices>,
  ): Promise<
    | TRes
    | {
      readonly 'inbound.response': InboundProtocolResponse;
      readonly 'inbound.http.earlyStreamCommitted'?: boolean;
    }
  > => {
    const outcome = await run(call, scope, res => res['inbound.response']);
    if (outcome.kind === 'passthrough') return outcome.value;
    if (outcome.kind === 'aborted') return { 'inbound.response': outcome.response };
    return {
      'inbound.response': outcome.response,
      'inbound.http.earlyStreamCommitted': true,
    };
  };

  return defineStep({
    name: `gateway:${PROTOCOL_OPS[protocol].slug}:early-stream`,
    services: service<GatewayServices>(),
    request: {
      needs: { stream: required<boolean>() },
    },
    response: {
      needs: {
        'inbound.response': required<InboundProtocolResponse>(),
      },
      consumes: ['inbound.response'],
      provides: {
        'inbound.response': required<InboundProtocolResponse>(),
        'inbound.http.earlyStreamCommitted': optional<boolean>(),
      },
    },
    shortCircuit: {
      'inbound.response': required<InboundProtocolResponse>(),
      'inbound.http.earlyStreamCommitted': optional<boolean>(),
    },
    // Synchronous trampoline drops `req` from the stack before any await so
    // multi-MB request payloads stay eligible for GC during slow upstream
    // TTFB and streaming.
    execute: (req, scope) => {
      const wantsStream = req.stream;
      const call = scope.next(req);
      if (!wantsStream || !scope.services.auth.clientSettings.earlyStreamResponse.byProtocol[protocol].value) {
        return call;
      }
      return finishExecute(call, scope);
    },
  });
};

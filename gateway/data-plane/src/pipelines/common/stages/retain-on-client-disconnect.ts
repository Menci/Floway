import {
  isAbortedOperationStreamError,
  operationStreamErrorToError,
} from '../lib/errors.ts';
import type { GatewayServices } from '../space.ts';
import {
  createStream,
  defineStep,
  err,
  isStream,
  required,
  service,
  type DetachedScope,
  type Result,
  type Scope,
  type Stream,
  type StreamReader,
} from '@floway-dev/pipeline';
import {
  abortedError,
  createAttemptRetentionController,
  operationOk,
  PROTOCOL_OPS,
  type OperationStreamError,
  type ProtocolOp,
  type ProtocolOperationResult,
  type ProtocolResponse,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const CLIENT_DISCONNECT_DRAIN_TIMEOUT_MS = 10 * 60 * 1000;

let clientDisconnectDrainTimeoutMsOverride: number | null = null;

export const setClientDisconnectDrainTimeoutMsForTesting = (
  ms: number | null,
): number | null => {
  const previous = clientDisconnectDrainTimeoutMsOverride;
  clientDisconnectDrainTimeoutMsOverride = ms;
  return previous;
};

const effectiveClientDisconnectDrainTimeoutMs = (): number =>
  clientDisconnectDrainTimeoutMsOverride ?? CLIENT_DISCONNECT_DRAIN_TIMEOUT_MS;

const raceWithAbort = <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ readonly kind: 'value'; readonly value: T } | { readonly kind: 'aborted' }> => {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      resolve({ kind: 'aborted' });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve({ kind: 'value', value });
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
};

// Per-attempt disconnect-retention boundary mounted directly above
// `record-metering`. Under `onClientDisconnect: 'complete'`, runs the
// downstream metering and dispatch subtree on `createAttemptRetentionController`'s
// isolated `attempt.signal` so outer stages observe `scope.signal.aborted === true`
// immediately on disconnect while an armed attempt finishes draining and settles
// metering in background work awaited by `HostScope.drainBackground()`.
export const createRetainOnClientDisconnectStage = <Op extends ProtocolOp>(op: Op) =>
  defineStep({
    name: `gateway:${PROTOCOL_OPS[op].slug}:retain-on-client-disconnect`,
    services: {
      needs: service<GatewayServices>(),
      provides: service<Pick<GatewayServices, 'attemptRetention'>>(),
    },
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
      },
    },
    response: {
      needs: {
        response: required<ProtocolOperationResult<Op>>(),
      },
      provides: {
        response: required<ProtocolOperationResult<Op>>(),
      },
    },
    shortCircuit: {
      response: required<ProtocolOperationResult<Op>>(),
    },
    execute: async (req, scope) => {
      if (req.model.options.onClientDisconnect !== 'complete') {
        return await scope.next(req);
      }

      if (scope.signal.aborted) {
        return { response: abortedError(scope.signal) };
      }

      const upstreamId = req.upstream.id;
      const dump = scope.services.dump;
      const onClientDisconnectRetained = scope.services.onClientDisconnectRetained;
      let closeDetachedResource: (() => Promise<void>) | null = null;

      const attempt = createAttemptRetentionController({
        scopeSignal: scope.signal,
        clientSignal: scope.services.clientSignal,
        drainTimeoutMs: effectiveClientDisconnectDrainTimeoutMs(),
        onRetained: () => {
          dump?.markClientDisconnected();
          closeDetachedResource = onClientDisconnectRetained?.() ?? null;
        },
        onTimeout: error => {
          dump?.failed(error);
        },
      });

      const cleanupAttempt = async (): Promise<void> => {
        attempt.dispose();
        const closeResource = closeDetachedResource;
        closeDetachedResource = null;
        if (closeResource !== null) {
          await closeResource();
        }
      };

      const stampRetainedOutcome = (res: { readonly response: ProtocolOperationResult<Op> }): void => {
        if (dump === null) return;
        if (res.response.ok) {
          dump.setUpstream(upstreamId);
          return;
        }
        if (res.response.error.kind === 'aborted') return;
        dump.setUpstream(upstreamId);
        if (res.response.error.kind === 'transport') {
          dump.failed(res.response.error.error);
        } else {
          dump.error('upstream');
        }
      };

      const drainRetainedReader = async (
        reader: StreamReader<unknown, OperationStreamError>,
        pendingNext: Promise<IteratorResult<Result<unknown, OperationStreamError>>> | null = null,
      ): Promise<void> => {
        if (pendingNext !== null) {
          const first = await pendingNext;
          if (first.done) return;
          if (!first.value.ok) {
            if (!isAbortedOperationStreamError(first.value.error) && !attempt.signal.aborted) {
              dump?.failed(operationStreamErrorToError(first.value.error));
            }
            return;
          }
        }
        for await (const item of reader) {
          if (!item.ok) {
            if (!isAbortedOperationStreamError(item.error) && !attempt.signal.aborted) {
              dump?.failed(operationStreamErrorToError(item.error));
            }
            return;
          }
        }
      };

      const runRetainedDrain = async (fn: () => Promise<void>): Promise<void> => {
        try {
          await fn();
        } catch (error) {
          dump?.failed(error);
          throw error;
        }
      };

      const drainRetainedStream = async (
        custody: Pick<Scope, 'open'>,
        stream: Stream<unknown, OperationStreamError>,
      ): Promise<void> => {
        const reader = custody.open(stream);
        try {
          await drainRetainedReader(reader);
        } finally {
          reader.discard();
        }
      };

      const childCall = scope.next(req, {
        signal: attempt.signal,
        services: { attemptRetention: attempt.control },
      });

      const detachRetainedCall = (
        run: (detached: DetachedScope) => Promise<void>,
      ): void => {
        scope.detach(async (_services, _log, detached) => {
          try {
            await runRetainedDrain(() => run(detached));
          } finally {
            detached.cancel(childCall);
            await cleanupAttempt();
          }
        }, { moveCalls: [childCall] });
      };

      const waited = await raceWithAbort(childCall, scope.signal).catch(async error => {
        await cleanupAttempt();
        throw error;
      });

      if (waited.kind === 'aborted') {
        if (!attempt.retained) {
          scope.cancel(childCall);
          await cleanupAttempt();
          return { response: abortedError(scope.signal) };
        }

        detachRetainedCall(async detached => {
          const bgRes = await childCall;
          stampRetainedOutcome(bgRes);
          if (bgRes.response.ok && isStream(bgRes.response.value.body)) {
            await drainRetainedStream(
              detached,
              bgRes.response.value.body as Stream<unknown, OperationStreamError>,
            );
          }
        });

        return { response: abortedError(scope.signal) };
      }

      const res = waited.value;

      if (scope.signal.aborted) {
        if (!attempt.retained) {
          scope.cancel(childCall);
          await cleanupAttempt();
          return { response: abortedError(scope.signal) };
        }
        stampRetainedOutcome(res);
        if (res.response.ok && isStream(res.response.value.body)) {
          const innerStream = res.response.value.body as Stream<unknown, OperationStreamError>;
          detachRetainedCall(detached => drainRetainedStream(detached, innerStream));
        } else {
          scope.cancel(childCall);
          await cleanupAttempt();
        }
        return { response: abortedError(scope.signal) };
      }

      if (!res.response.ok || !isStream(res.response.value.body)) {
        await cleanupAttempt();
        return res;
      }

      const innerStream = res.response.value.body as Stream<unknown, OperationStreamError>;
      const wrappedStream = createStream(scope, producer => (async function* () {
        const reader = producer.open(innerStream);
        let pendingNext: Promise<IteratorResult<Result<unknown, OperationStreamError>>> | null = null;
        try {
          while (!producer.signal.aborted) {
            pendingNext = reader.next();
            const step = await raceWithAbort(pendingNext, producer.signal);
            if (step.kind === 'aborted') {
              break;
            }
            pendingNext = null;
            if (step.value.done) {
              return;
            }
            const item = step.value.value;
            yield item;
            if (!item.ok) {
              return;
            }
          }

          if (!attempt.retained) {
            yield err<OperationStreamError>({ kind: 'aborted', reason: producer.signal.reason });
            return;
          }

          // Yield terminal abort to the foreground consumer immediately; discarding
          // `wrappedStream` resumes this generator in background disposal to consume
          // `innerStream` to EOF without yielding further items.
          yield err<OperationStreamError>({ kind: 'aborted', reason: producer.signal.reason });

          const inflight = pendingNext;
          pendingNext = null;
          await runRetainedDrain(() => drainRetainedReader(reader, inflight));
        } finally {
          if (pendingNext !== null) void pendingNext.catch(() => {});
          reader.discard();
          await cleanupAttempt();
        }
      })(), {
        moveResources: [innerStream],
        onDisposeUnopened: async producer => {
          try {
            if (!attempt.retained) {
              attempt.abort(producer.signal.reason);
              return;
            }
            await runRetainedDrain(() => drainRetainedStream(producer, innerStream));
          } finally {
            await cleanupAttempt();
          }
        },
      });

      return {
        ...res,
        response: operationOk(res.response.value.head, wrappedStream as ProtocolResponse<Op>),
      };
    },
  });

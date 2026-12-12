import { isResource } from './core/resource.ts';
import type { Resource } from './core/resource.ts';
import { createScopedResource } from './core/runtime/host.ts';
import type { Scope } from './core/scope.ts';
import { isResult } from './result.ts';
import type { Result } from './result.ts';

declare const STREAM_BRAND: unique symbol;

export interface StreamReader<out T, out E = never> extends AsyncIterableIterator<Result<T, E>> {
  discard(): void;
}

// `Stream<T, E>` uses a single cancellation channel (`scope.signal`), starts
// its producer lazily on the first pull, and disposes by completing
// immediately without starting its producer when never pulled (still discarding
// any moved source) or by draining an active producer to native `{ done: true }`
// through its normal completion path.
//
// Why this design holds:
// - Abandoning a live I/O-backed stream always cancels the owning call first
//   (`host.cancel(call)`, `scope.cancel(call)`, or abnormal stage exit via
//   `cleanupScopeAbnormalExit`), aborting `scope.signal` synchronously before
//   `dispose()` drains. Leaf I/O checks `producer.signal` and terminates
//   immediately; streams that already reached protocol completion close to EOF
//   naturally.
// - Draining through normal iteration gives every producer one predictable
//   exit path for `finally` cleanup, keeping yield points deterministic and
//   stage `catch` blocks reserved for real errors.
// - Stream `Err` items represent transport, framing, parse, premature-EOF, or
//   abort faults; syntactically valid protocol wire error events travel as
//   `Ok` items, and `throw` inside a producer unconditionally panics.
//
// If discarding a stream appears to keep draining an open socket or hang,
// treat it first as a symptom that calling business code violated the
// call-cancellation contract (discarding a live stream while leaving its
// owning call active) or that the call chain was misread; audit the business
// caller's cancel-before-discard path before suspecting `Stream`.
export interface Stream<out T, out E = never> extends Resource<StreamReader<T, E>> {
  readonly [STREAM_BRAND]: () => readonly [T, E];
}

type ResultOk<Item> = Item extends { readonly ok: true; readonly value: infer T } ? T : never;
type ResultErr<Item> = Item extends { readonly ok: false; readonly error: infer E } ? E : never;
type StreamProducerScope<TScope extends Scope> =
  TScope extends { readonly close: () => void } ? Scope : TScope;

const streamHandles = new WeakSet<object>();

export const isStream = (value: unknown): value is Stream<unknown, unknown> =>
  isResource(value) && streamHandles.has(value);

const noop = (): void => {};

const buildStream = <
  Item extends Result<any, any>,
  TScope extends Scope,
>(
  scope: TScope,
  movedResources: readonly Resource<unknown>[],
  movedCalls: readonly Promise<unknown>[],
  makeIterable: (producer: StreamProducerScope<TScope>) => AsyncIterable<Item>,
  onDisposeUnopened?: () => void | Promise<void>,
): Stream<ResultOk<Item>, ResultErr<Item>> => {
  type T = ResultOk<Item>;
  type E = ResultErr<Item>;

  const resource = createScopedResource<StreamReader<T, E>, TScope>(scope, {
    ...(movedResources.length === 0 ? {} : { moveResources: movedResources }),
    ...(movedCalls.length === 0 ? {} : { moveCalls: movedCalls }),
    setup: ({ scope: childScope, control, assertValue }) => {
      let iterator: AsyncIterator<Item> | null = null;
      let pullRequested = false;
      let inFlight: Promise<unknown> | null = null;
      let queue: Promise<void> | null = null;
      let terminalErrSeen = false;
      let done = false;
      let panicked = false;
      let panicError: unknown;
      let discarded = false;
      let drainStarted = false;

      const ensureIterator = (): AsyncIterator<Item> => {
        iterator ??= makeIterable(childScope as StreamProducerScope<TScope>)[Symbol.asyncIterator]();
        return iterator;
      };

      const pullOnce = async (isDrain: boolean): Promise<IteratorResult<Result<T, E>, undefined>> => {
        try {
          if (panicked) {
            if (isDrain) return { done: true, value: undefined };
            throw new Error('Stream has already panicked', { cause: panicError });
          }
          if (done) return { done: true, value: undefined };

          try {
            const step = await ensureIterator().next();
            if (step.done) {
              done = true;
              control.finish();
              return { done: true, value: undefined };
            }
            if (terminalErrSeen) {
              throw new Error('Stream yielded a value after terminal Err');
            }
            if (!isResult(step.value)) {
              throw new Error('Stream must yield Result values created with ok() or err()');
            }
            if (!step.value.ok) {
              terminalErrSeen = true;
              control.settle();
            }
            if (assertValue !== null && !isDrain) assertValue(step.value);
            return step as IteratorResult<Result<T, E>, undefined>;
          } catch (error) {
            panicked = true;
            panicError = error;
            done = true;
            control.fail();
            throw error;
          }
        } finally {
          inFlight = null;
        }
      };

      const enqueuePull = (): Promise<IteratorResult<Result<T, E>, undefined>> => {
        const base = queue ?? inFlight!.then(noop, noop);
        const stepPromise = base.then(() => pullOnce(false));
        const nextQueue = stepPromise.then(noop, noop);
        queue = nextQueue;
        void nextQueue.then(() => {
          if (queue === nextQueue) queue = null;
        });
        return stepPromise;
      };

      return {
        open: softDiscard => {
          const reader: StreamReader<T, E> = {
            next: () => {
              if (discarded) {
                return Promise.reject(new Error('Cannot read from StreamReader: custody has ended'));
              }
              pullRequested = true;
              if (inFlight === null && queue === null) {
                const stepPromise = pullOnce(false);
                if (!done && !panicked) inFlight = stepPromise;
                return stepPromise;
              }
              return enqueuePull();
            },
            return: () => Promise.resolve({ done: true as const, value: undefined }),
            discard: softDiscard,
            [Symbol.asyncIterator]() { return reader; },
          };
          return reader;
        },
        dispose: () => {
          discarded = true;
          if (drainStarted) return;
          drainStarted = true;
          if (done) return;
          if (!pullRequested) {
            done = true;
            // Cancel moved calls before discarding moved resources so leaf I/O
            // observes `signal.aborted === true` synchronously before drain.
            for (const movedCall of movedCalls) childScope.cancel(movedCall);
            for (const movedResource of movedResources) childScope.discard(movedResource);
            if (onDisposeUnopened !== undefined) {
              try {
                const cleanup = onDisposeUnopened();
                if (cleanup instanceof Promise) {
                  const settled = cleanup.then(
                    () => { control.finish(); },
                    error => {
                      panicked = true;
                      panicError = error;
                      control.fail();
                      throw error;
                    },
                  );
                  queue = settled.then(noop, noop);
                  return settled;
                }
              } catch (error) {
                panicked = true;
                panicError = error;
                control.fail();
                throw error;
              }
            }
            control.finish();
            return;
          }
          // Drain through the single normal exit path; active leaf I/O is
          // interrupted by `scope.signal` when the owning call is cancelled.
          const drainLoop = async (): Promise<void> => {
            while (!done) {
              const step = await pullOnce(true);
              if (step.done) break;
            }
          };
          const drain = queue !== null
            ? queue.then(drainLoop)
            : inFlight !== null
              ? inFlight.then(noop, noop).then(drainLoop)
              : drainLoop();
          queue = drain.then(noop, noop);
          return drain;
        },
      };
    },
  });

  streamHandles.add(resource);
  return resource as Stream<T, E>;
};

// `factory` stays alive for the entire stream lifetime. Callers must extract
// only the scalar values required during streaming before invoking
// `createStream` so request payloads become eligible for GC as soon as the
// owning stage returns.
export const createStream = <
  Item extends Result<any, any> = never,
  TScope extends Scope = Scope,
>(
  scope: TScope,
  factory: (producer: StreamProducerScope<TScope>) => AsyncIterable<Item>,
  options?: { readonly onDisposeUnopened?: () => void | Promise<void> },
): Stream<ResultOk<Item>, ResultErr<Item>> =>
  buildStream(scope, [], [], factory, options?.onDisposeUnopened);

// `factory` stays alive for the entire stream lifetime. Callers must extract
// only the scalar values required during streaming before invoking
// `transformStream` so request payloads become eligible for GC as soon as the
// owning stage returns.
export const transformStream = <
  TIn,
  EIn,
  Item extends Result<any, any> = never,
  TScope extends Scope = Scope,
>(
  scope: TScope,
  source: Stream<TIn, EIn>,
  factory: (reader: StreamReader<TIn, EIn>, producer: StreamProducerScope<TScope>) => AsyncIterable<Item>,
): Stream<ResultOk<Item>, ResultErr<Item>> =>
  buildStream(scope, [source], [], producer => factory(producer.open(source), producer));

// Adopts an active child call (`scope.next`, `scope.to.*`, or `scope.run`)
// into a lazy `Stream` whose producer owns the call's cancellation and
// response-resource custody. The producer must call `producer.cancel(call)`
// before normal exit; disposing the stream before first pull or on abnormal
// exit cancels the call automatically. Callers must extract only scalar values
// before invoking `streamFromCall` so request payloads remain GC-eligible.
export const streamFromCall = <
  TRes,
  Item extends Result<any, any> = never,
  TScope extends Scope = Scope,
>(
  scope: TScope,
  call: Promise<TRes>,
  factory: (call: Promise<TRes>, producer: StreamProducerScope<TScope>) => AsyncIterable<Item>,
): Stream<ResultOk<Item>, ResultErr<Item>> =>
  buildStream(scope, [], [call], producer => factory(call, producer));

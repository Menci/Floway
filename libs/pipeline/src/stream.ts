import { isResource } from './core/resource.ts';
import type { Resource } from './core/resource.ts';
import { createScopedResource } from './core/runtime/host.ts';
import type { ResourceChildScopeOf } from './core/runtime/host.ts';
import type { Scope } from './core/scope.ts';
import { err, isResult, ok } from './result.ts';
import type { Err, Ok, Result } from './result.ts';

declare const STREAM_BRAND: unique symbol;

export interface StreamReader<out T, out E = never> extends AsyncIterableIterator<Result<T, E>> {
  discard(): void;
}

// `Stream<T, E>` uses a single cancellation channel (`scope.signal`), starts
// its producer lazily on the first pull, and disposes by completing
// immediately without starting its producer when never pulled (still cancelling
// any moved calls and discarding any moved resources) or by draining an active
// producer to native `{ done: true }` through its normal completion path.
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

export interface CreateStreamOptions {
  readonly moveResources?: readonly Resource<unknown>[];
  readonly moveCalls?: readonly Promise<unknown>[];
  readonly onDisposeUnopened?: () => void | Promise<void>;
}

type ResultOk<Item> = Item extends { readonly ok: true; readonly value: infer T } ? T : never;
type ResultErr<Item> = Item extends { readonly ok: false; readonly error: infer E } ? E : never;

const streamHandles = new WeakSet<object>();

export const isStream = (value: unknown): value is Stream<unknown, unknown> =>
  isResource(value) && streamHandles.has(value);

const noop = (): void => {};
const EMPTY_RESOURCES: readonly Resource<unknown>[] = [];
const EMPTY_CALLS: readonly Promise<unknown>[] = [];

// `factory` stays alive for the entire stream lifetime. Extract only the
// scalars and moved resources/calls needed during streaming before calling
// `createStream` so request payloads become eligible for GC on stage return.
export const createStream = <
  Item extends Result<any, any> = never,
  TScope extends Scope = Scope,
>(
  scope: TScope,
  factory: (producer: ResourceChildScopeOf<TScope>) => AsyncIterable<Item>,
  options?: CreateStreamOptions,
): Stream<ResultOk<Item>, ResultErr<Item>> => {
  type T = ResultOk<Item>;
  type E = ResultErr<Item>;

  const movedResources = options?.moveResources !== undefined && options.moveResources.length > 0
    ? [...options.moveResources]
    : EMPTY_RESOURCES;
  const movedCalls = options?.moveCalls !== undefined && options.moveCalls.length > 0
    ? [...options.moveCalls]
    : EMPTY_CALLS;
  const onDisposeUnopened = options?.onDisposeUnopened;

  const resource = createScopedResource<StreamReader<T, E>, TScope>(scope, {
    moveResources: movedResources,
    moveCalls: movedCalls,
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
        iterator ??= factory(childScope)[Symbol.asyncIterator]();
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
            // Cancel moved calls before discarding unopened moved resources so moved
            // call subtrees abort synchronously before any resource `dispose()` runs.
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

export interface StreamTransformController<in TOut, in EOut = never> {
  readonly emit: (value: TOut) => void;
  readonly fail: (error: EOut) => void;
  readonly end: () => void;
}

// Moves custody of `source` and forwards upstream `Err` items verbatim.
// `transform` stays alive for the stream lifetime; extract only the values
// needed during streaming beforehand so request payloads stay eligible for GC
// on stage return.
export const transformStream = <TIn, EIn, TOut = TIn, EOut = EIn>(
  scope: Scope,
  source: Stream<TIn, EIn>,
  transform: (value: TIn, controller: StreamTransformController<TOut, EOut>) => void,
): Stream<TOut, EIn | EOut> =>
  createStream<Ok<TOut> | Err<EIn | EOut>>(scope, producer => (async function* () {
    const reader = producer.open(source);
    const pending: TOut[] = [];
    let ended = false;
    let terminalErr: Err<EOut> | null = null;

    const controller: StreamTransformController<TOut, EOut> = {
      emit: value => {
        if (ended) throw new Error('Cannot emit after stream transform has ended');
        pending.push(value);
      },
      fail: error => {
        if (ended) throw new Error('Cannot fail after stream transform has ended');
        ended = true;
        terminalErr = err(error);
      },
      end: () => {
        if (ended) throw new Error('Cannot end after stream transform has ended');
        ended = true;
      },
    };

    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }

        transform(item.value, controller);

        for (const value of pending) {
          yield Object.is(value, item.value) ? (item as unknown as Ok<TOut>) : ok(value);
        }
        pending.length = 0;

        if (terminalErr !== null) {
          yield terminalErr;
          return;
        }
        if (ended) return;
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [source] });

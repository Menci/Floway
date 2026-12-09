import { isResult } from './result.ts';
import type { Result } from './result.ts';
import { isResource } from '@floway-dev/pipeline-core';
import type { Resource, StageScope } from '@floway-dev/pipeline-core';

declare const STREAM_BRAND: unique symbol;

export interface StreamReader<out T, out E = never> extends AsyncIterableIterator<Result<T, E>> {
  discard(): void;
}

// `Stream<T, E>` intentionally has ONE cancellation channel (`scope.signal`),
// starts its producer lazily on first pull, drains to native `{ done: true }`
// on `dispose()`, and NEVER calls `iterator.return()` or exposes a secondary
// `disposeSignal`.
//
// Why this holds:
// - Every abandonment of a live I/O-backed stream in our architecture cancels
//   the owning call (`host.cancel(call)`, `scope.cancel(call)`, or abnormal
//   stage exit via `cleanupScopeAbnormalExit`), which aborts `scope.signal`
//   synchronously before `dispose()` drains. Leaf I/O checks `producer.signal`
//   and cancels immediately with zero extra reads; streams that already reached
//   protocol completion close to EOF naturally.
// - Avoiding `iterator.return()` and secondary disposal signals keeps every
//   producer free of hidden exit jumps at every `yield`, ensures `finally`
//   blocks run on one predictable path, and prevents internal cancellation
//   sentinels from leaking into stage `catch` blocks.
// - Stream `Err` values represent transport, framing, parse, premature-EOF, or
//   abort faults; valid protocol wire error events remain `Ok` items, and
//   `throw` inside a producer unconditionally panics.
//
// If this looks wrong — e.g. if discarding a stream appears to keep draining an
// open remote socket or hang — it is far more likely that calling business code
// violated the call-cancellation contract (discarding a live stream without
// cancelling its owning call) or that the call chain was misread. Verify the
// business caller before changing `Stream` to add `iterator.return()` or a
// second cancellation signal.
export interface Stream<out T, out E = never> extends Resource<StreamReader<T, E>> {
  readonly [STREAM_BRAND]: () => readonly [T, E];
}

type ResultOk<Item> = Item extends { readonly ok: true; readonly value: infer T } ? T : never;
type ResultErr<Item> = Item extends { readonly ok: false; readonly error: infer E } ? E : never;

const streamHandles = new WeakSet<object>();

export const isStream = (value: unknown): value is Stream<unknown, unknown> =>
  isResource(value) && streamHandles.has(value);

const buildStream = <
  Item extends Result<any, any>,
  TScope extends StageScope<any>,
>(
  scope: TScope,
  movedSource: Resource<unknown> | null,
  makeIterable: (producer: TScope) => AsyncIterable<Item>,
): Stream<ResultOk<Item>, ResultErr<Item>> => {
  type T = ResultOk<Item>;
  type E = ResultErr<Item>;

  const resource = scope.createResource<StreamReader<T, E>>({
    ...(movedSource === null ? {} : { move: [movedSource] }),
    setup: ({ scope: childScope, control, assertValue }) => {
      let iterator: AsyncIterator<Item> | null = null;
      let queue: Promise<void> = Promise.resolve();
      let terminalErrSeen = false;
      let done = false;
      let panicked = false;
      let panicError: unknown;
      let discarded = false;
      let drainStarted = false;

      const ensureIterator = (): AsyncIterator<Item> => {
        iterator ??= makeIterable(childScope as TScope)[Symbol.asyncIterator]();
        return iterator;
      };

      const pullOnce = async (isDrain: boolean): Promise<IteratorResult<Result<T, E>, undefined>> => {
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
          return { done: false, value: step.value as Result<T, E> };
        } catch (error) {
          panicked = true;
          panicError = error;
          done = true;
          control.fail();
          throw error;
        }
      };

      return {
        open: softDiscard => {
          const reader: StreamReader<T, E> = {
            next: () => {
              if (discarded) {
                return Promise.reject(new Error('Cannot read from StreamReader: custody has ended'));
              }
              const stepPromise = queue.then(() => pullOnce(false));
              queue = stepPromise.then(() => {}, () => {});
              return stepPromise;
            },
            return: () => Promise.resolve({ done: true as const, value: undefined }),
            discard: () => { softDiscard(); },
            [Symbol.asyncIterator]() { return reader; },
          };
          return reader;
        },
        dispose: () => {
          discarded = true;
          if (drainStarted) return;
          drainStarted = true;
          if (done) return;
          // Drain through the single normal exit path (no `iterator.return()`);
          // active leaf I/O is interrupted by `scope.signal` when the owning
          // call is cancelled.
          const drain = queue.then(async () => {
            while (!done) {
              const step = await pullOnce(true);
              if (step.done) break;
            }
          });
          queue = drain.then(() => {}, () => {});
          return drain;
        },
      };
    },
  });

  streamHandles.add(resource);
  return resource as Stream<T, E>;
};

export const createStream = <
  Item extends Result<any, any> = never,
  TScope extends StageScope<any> = StageScope<any>,
>(
  scope: TScope,
  factory: (producer: TScope) => AsyncIterable<Item>,
): Stream<ResultOk<Item>, ResultErr<Item>> =>
  buildStream(scope, null, factory);

export const transformStream = <
  TIn,
  EIn,
  Item extends Result<any, any> = never,
  TScope extends StageScope<any> = StageScope<any>,
>(
  scope: TScope,
  source: Stream<TIn, EIn>,
  factory: (reader: StreamReader<TIn, EIn>, producer: TScope) => AsyncIterable<Item>,
): Stream<ResultOk<Item>, ResultErr<Item>> =>
  buildStream(scope, source, producer => factory(producer.open(source), producer));

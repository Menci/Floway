import { isResult } from './result.ts';
import type { Result } from './result.ts';
import { isResource } from '@floway-dev/pipeline-core';
import type { Resource, StageScope } from '@floway-dev/pipeline-core';

declare const STREAM_BRAND: unique symbol;

const STREAM_DISPOSED = Symbol('floway.pipeline.streamDisposed');

export type StreamScope<S = unknown, Next = never, To = never> = StageScope<S, Next, To> & {
  readonly disposeSignal: AbortSignal;
};

type StreamScopeOf<TScope extends StageScope<any>> = TScope & {
  readonly disposeSignal: AbortSignal;
};

export interface StreamReader<out T, out E = never> extends AsyncIterableIterator<Result<T, E>> {
  discard(): void;
}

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
  TIn = never,
  EIn = never,
>(
  scope: TScope,
  source: Stream<TIn, EIn> | null,
  makeIterable: (
    producer: StreamScopeOf<TScope>,
    sourceReader: StreamReader<TIn, EIn> | null,
  ) => AsyncIterable<Item>,
): Stream<ResultOk<Item>, ResultErr<Item>> => {
  type T = ResultOk<Item>;
  type E = ResultErr<Item>;

  const resource = scope.createResource<StreamReader<T, E>>({
    ...(source === null ? {} : { move: [source] }),
    setup: ({ scope: childScope, control, assertValue }) => {
      const disposeController = new AbortController();
      const streamScope: StreamScopeOf<TScope> = Object.create(childScope, {
        disposeSignal: { value: disposeController.signal, enumerable: true },
      });

      let iterator: AsyncIterator<Item> | null = null;
      let queue: Promise<void> = Promise.resolve();
      let started = false;
      let pendingPulls = 0;
      let sourceInFlightPulls = 0;
      let terminalErrSeen = false;
      let done = false;
      let panicked = false;
      let panicError: unknown;
      let discarded = false;
      let disposeStarted = false;

      const rawSourceReader = source === null ? null : childScope.open(source);
      let wrappedSourceReader: StreamReader<TIn, EIn> | null = null;
      if (rawSourceReader !== null) {
        const sourceProxy: StreamReader<TIn, EIn> = {
          next: async () => {
            if (discarded) throw STREAM_DISPOSED;
            sourceInFlightPulls += 1;
            try {
              const step = await rawSourceReader.next();
              if (discarded && step.done) throw STREAM_DISPOSED;
              return step;
            } finally {
              sourceInFlightPulls -= 1;
            }
          },
          return: () => Promise.resolve({ done: true as const, value: undefined }),
          discard: () => { rawSourceReader.discard(); },
          [Symbol.asyncIterator]() { return sourceProxy; },
        };
        wrappedSourceReader = sourceProxy;
      }

      // Invoke factory eagerly inside setup so leaf I/O producers can bind
      // disposeSignal listeners before the first pull (O(1) unopened disposal).
      let iterable: AsyncIterable<Item>;
      try {
        iterable = makeIterable(streamScope, wrappedSourceReader);
      } catch (error) {
        disposeController.abort();
        rawSourceReader?.discard();
        throw error;
      }

      const ensureIterator = (): AsyncIterator<Item> => {
        iterator ??= iterable[Symbol.asyncIterator]();
        return iterator;
      };

      const pullOnce = async (): Promise<IteratorResult<Result<T, E>, undefined>> => {
        try {
          if (panicked) {
            throw new Error('Stream has already panicked', { cause: panicError });
          }
          if (done) return { done: true, value: undefined };

          try {
            const step = await ensureIterator().next();
            if (step.done) {
              done = true;
              if (!discarded) control.finish();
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
            if (assertValue !== null) assertValue(step.value);
            return { done: false, value: step.value as Result<T, E> };
          } catch (error) {
            if (error === STREAM_DISPOSED) {
              done = true;
              return { done: true, value: undefined };
            }
            panicked = true;
            panicError = error;
            done = true;
            control.fail();
            throw error;
          }
        } finally {
          pendingPulls -= 1;
        }
      };

      return {
        open: softDiscard => {
          const reader: StreamReader<T, E> = {
            next: () => {
              if (discarded) {
                return Promise.reject(new Error('Cannot read from StreamReader: custody has ended'));
              }
              started = true;
              pendingPulls += 1;
              const stepPromise = queue.then(() => pullOnce());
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
          if (disposeStarted) return;
          disposeStarted = true;
          if (done) return;

          disposeController.abort();

          if (!started) {
            done = true;
            rawSourceReader?.discard();
            return;
          }

          // Break nested transformStream mid-pull deadlocks by discarding the
          // upstream source before waiting on our own serialized pull queue.
          if (pendingPulls > 0 || sourceInFlightPulls > 0) {
            rawSourceReader?.discard();
          }

          const teardown = queue.then(async () => {
            try {
              if (done) return;
              done = true;
              await iterator?.return?.();
            } catch (error) {
              if (error !== STREAM_DISPOSED) {
                panicked = true;
                panicError = error;
                control.fail();
                throw error;
              }
            } finally {
              rawSourceReader?.discard();
            }
          });
          queue = teardown.then(() => {}, () => {});
          return teardown;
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
  factory: (producer: StreamScopeOf<TScope>) => AsyncIterable<Item>,
): Stream<ResultOk<Item>, ResultErr<Item>> =>
  buildStream(scope, null, producer => factory(producer));

export const transformStream = <
  TIn,
  EIn,
  Item extends Result<any, any> = never,
  TScope extends StageScope<any> = StageScope<any>,
>(
  scope: TScope,
  source: Stream<TIn, EIn>,
  factory: (reader: StreamReader<TIn, EIn>, producer: StreamScopeOf<TScope>) => AsyncIterable<Item>,
): Stream<ResultOk<Item>, ResultErr<Item>> =>
  buildStream(scope, source, (producer, reader) => factory(reader!, producer));

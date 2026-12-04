import { isResult } from '../base/result.ts';
import type { Result } from '../base/result.ts';
import type { BackgroundSink, ProducerLifecycle } from '../lifecycle.ts';

declare const MANAGED_STREAM_BRAND: unique symbol;

export interface ManagedStream<out T, out E = never> {
  readonly [MANAGED_STREAM_BRAND]: { readonly value: T; readonly error: E };
}

export interface StreamCursor<T, E> extends AsyncIterable<Result<T, E>> {
  readonly next: () => Promise<IteratorResult<Result<T, E>, void>>;
  readonly discard: () => void;
  readonly [Symbol.asyncIterator]: () => AsyncIterator<Result<T, E>, void, undefined>;
}

export interface StreamOwner {
  readonly ownedStreams: Set<StreamInternal>;
  readonly background: BackgroundSink;
  readonly assertValue: ((value: unknown) => void) | null;
}

export type StreamStatus = 'unopened' | 'opened' | 'err-delivered' | 'done' | 'panicked' | 'discarded';

interface Waiter<T> {
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

export interface StreamInternal {
  readonly iterator: AsyncIterator<Result<unknown, unknown>>;
  readonly producerLifecycle: ProducerLifecycle;
  readonly background: BackgroundSink;
  readonly assertValue: ((value: unknown) => void) | null;
  owner: StreamOwner | null;
  state: StreamStatus;
  sawErr: boolean;
  sourceFinished: boolean;
  panicReason: unknown;
  drainRequested: boolean;
  drainWaiter: Waiter<void> | null;
  pumpRunning: boolean;
  readonly readQueue: Waiter<IteratorResult<Result<unknown, unknown>, void>>[];
}

class ManagedStreamHandle {
  constructor() { Object.freeze(this); }
  get [Symbol.toStringTag](): string { return 'ManagedStream'; }
}

const streamInternals = new WeakMap<object, StreamInternal>();

export const isManagedStream = (value: unknown): value is ManagedStream<unknown, unknown> =>
  typeof value === 'object' && value !== null && streamInternals.has(value);

export const getStreamInternal = (stream: unknown): StreamInternal | undefined =>
  typeof stream === 'object' && stream !== null ? streamInternals.get(stream) : undefined;

const settleDrain = (internal: StreamInternal, failed: boolean, error?: unknown): void => {
  const waiter = internal.drainWaiter;
  if (waiter === null) return;
  internal.drainWaiter = null;
  if (failed) waiter.reject(error);
  else waiter.resolve();
};

const pumpStream = async (internal: StreamInternal): Promise<void> => {
  if (internal.pumpRunning) return;
  internal.pumpRunning = true;

  try {
    while (internal.readQueue.length > 0 || internal.drainRequested) {
      if (internal.sourceFinished) {
        for (const w of internal.readQueue.splice(0)) w.resolve({ done: true, value: undefined });
        settleDrain(internal, false);
        break;
      }

      const waiter = internal.readQueue.shift();
      try {
        const step = await internal.iterator.next();
        if (step.done) {
          internal.sourceFinished = true;
          internal.producerLifecycle.checkNormalExit();
          if (internal.state !== 'discarded') {
            internal.state = 'done';
            internal.owner?.ownedStreams.delete(internal);
            internal.owner = null;
          }
          waiter?.resolve({ done: true, value: undefined });
        } else {
          if (internal.sawErr) throw new Error('Floway stream yielded a frame after terminal Err');
          const item = step.value;
          if (!isResult(item)) throw new Error('Floway stream must yield Result<T, E> values');
          internal.assertValue?.(item);
          if (!item.ok) {
            internal.sawErr = true;
            if (internal.state !== 'discarded') internal.state = 'err-delivered';
          }
          waiter?.resolve({ done: false, value: item });
        }
      } catch (error) {
        internal.sourceFinished = true;
        internal.panicReason = error;
        internal.producerLifecycle.cleanupAbnormalExit();
        if (waiter !== undefined) {
          if (internal.state !== 'discarded') {
            internal.state = 'panicked';
            internal.owner?.ownedStreams.delete(internal);
            internal.owner = null;
          }
          waiter.reject(error);
          const subsequentError = new Error('Stream has already panicked', { cause: error });
          for (const w of internal.readQueue.splice(0)) w.reject(subsequentError);
          settleDrain(internal, false);
        } else {
          settleDrain(internal, true, error);
        }
        break;
      }
    }
    if (internal.drainRequested && internal.sourceFinished) settleDrain(internal, false);
  } finally {
    internal.pumpRunning = false;
    if (internal.readQueue.length > 0 || (internal.drainRequested && !internal.sourceFinished)) {
      void pumpStream(internal);
    }
  }
};

const startBackgroundDrain = (internal: StreamInternal): void => {
  if (internal.drainRequested) return;
  internal.drainRequested = true;
  if (internal.sourceFinished) return;
  const drainPromise = new Promise<void>((resolve, reject) => {
    internal.drainWaiter = { resolve, reject };
  });
  internal.background.submitBackground(drainPromise, 'stream-drain');
  void pumpStream(internal);
};

export const createManagedStream = <T, E, Scope>(
  owner: StreamOwner,
  factory: (scope: Scope) => AsyncIterable<Result<T, E>>,
  producerScope: Scope,
  producerLifecycle: ProducerLifecycle,
): ManagedStream<T, E> => {
  let iterator: AsyncIterator<Result<unknown, unknown>>;
  try {
    const iterable = factory(producerScope);
    const iterFn = iterable?.[Symbol.asyncIterator];
    if (typeof iterFn !== 'function') throw new Error('Stream factory must return an AsyncIterable');
    iterator = iterFn.call(iterable) as AsyncIterator<Result<unknown, unknown>>;
  } catch (error) {
    producerLifecycle.cleanupAbnormalExit();
    throw error;
  }

  const handle = new ManagedStreamHandle() as unknown as ManagedStream<T, E>;
  const internal: StreamInternal = {
    iterator,
    producerLifecycle,
    background: owner.background,
    assertValue: owner.assertValue,
    owner,
    state: 'unopened',
    sawErr: false,
    sourceFinished: false,
    panicReason: undefined,
    drainRequested: false,
    drainWaiter: null,
    pumpRunning: false,
    readQueue: [],
  };
  streamInternals.set(handle, internal);
  owner.ownedStreams.add(internal);
  return handle;
};

export const discardManagedStream = (owner: StreamOwner, internal: StreamInternal, strict: boolean): void => {
  if (strict) {
    if (internal.owner !== owner || (internal.state !== 'unopened' && internal.state !== 'opened')) {
      throw new Error('Cannot discard ManagedStream: holder does not hold active custody');
    }
  } else {
    if (internal.owner !== owner) return;
    if (internal.state === 'done' || internal.state === 'panicked' || internal.state === 'discarded') {
      owner.ownedStreams.delete(internal);
      internal.owner = null;
      return;
    }
  }
  owner.ownedStreams.delete(internal);
  internal.owner = null;
  internal.state = 'discarded';
  startBackgroundDrain(internal);
};

export const openManagedStream = <T, E>(owner: StreamOwner, stream: ManagedStream<T, E>): StreamCursor<T, E> => {
  const internal = getStreamInternal(stream);
  if (internal === undefined) throw new Error('Invalid ManagedStream handle');
  if (internal.owner !== owner || internal.state !== 'unopened') {
    throw new Error('Cannot open ManagedStream: holder does not own unopened custody');
  }
  internal.state = 'opened';

  const next = (): Promise<IteratorResult<Result<T, E>, void>> => {
    if (internal.state === 'done') return Promise.resolve({ done: true, value: undefined });
    if (internal.state === 'discarded' || internal.owner !== owner) {
      return Promise.reject(new Error('Stream cursor no longer holds custody'));
    }
    if (internal.state === 'panicked') {
      return Promise.reject(new Error('Stream has already panicked', { cause: internal.panicReason }));
    }
    return new Promise<IteratorResult<Result<T, E>, void>>((resolve, reject) => {
      internal.readQueue.push({
        resolve: resolve as (r: IteratorResult<Result<unknown, unknown>, void>) => void,
        reject,
      });
      void pumpStream(internal);
    });
  };

  return {
    next,
    discard: () => discardManagedStream(owner, internal, false),
    [Symbol.asyncIterator]: () => ({
      next,
      // Leaving `for await` early must not throw here so enclosing `finally` cleanup runs.
      return: () => Promise.resolve({ done: true as const, value: undefined }),
    }),
  };
};

export const transferStreamOwnership = (fromOwner: StreamOwner, toOwner: StreamOwner, internal: StreamInternal): void => {
  if (internal.owner !== fromOwner) throw new Error('Cannot transfer ManagedStream: caller does not hold custody');
  if (internal.state !== 'unopened') {
    throw new Error(`Cannot transfer ManagedStream in "${internal.state}" state: only unopened streams may transfer`);
  }
  fromOwner.ownedStreams.delete(internal);
  internal.owner = toOwner;
  toOwner.ownedStreams.add(internal);
};

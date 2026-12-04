import { deepFreeze, registerStreamHandleObject } from './mode.ts';
import { isResult } from './result.ts';
import type { Result } from './result.ts';
import type { BackgroundErrorContext, Deferred, ExtractorMap, ManagedStream, StreamCursor } from './types.ts';

export interface BackgroundSink {
  readonly submitBackground: (promise: Promise<unknown>, context: BackgroundErrorContext) => void;
}

export interface ProducerLifecycle {
  readonly checkNormalExit: () => void;
  readonly cleanupAbnormalExit: () => void;
}

export interface HandleOwner {
  readonly strict: boolean;
  readonly ownedStreams: Set<StreamInternal>;
  readonly createdDeferreds: Set<DeferredInternal>;
  readonly deferredSink: DeferredSink | null;
  readonly background: BackgroundSink;
}

class ManagedStreamHandle {
  constructor() { Object.freeze(this); }
  get [Symbol.toStringTag](): string { return 'ManagedStream'; }
}

class DeferredHandle {
  constructor() { Object.freeze(this); }
  get [Symbol.toStringTag](): string { return 'Deferred'; }
}

export type StreamStatus = 'unopened' | 'opened' | 'err-delivered' | 'done' | 'panicked' | 'discarded';

interface Waiter<T> {
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

export interface StreamInternal {
  readonly strict: boolean;
  readonly iterator: AsyncIterator<Result<unknown, unknown>>;
  readonly producerLifecycle: ProducerLifecycle;
  readonly background: BackgroundSink;
  owner: HandleOwner | null;
  state: StreamStatus;
  sawErr: boolean;
  sourceFinished: boolean;
  panicReason: unknown;
  drainRequested: boolean;
  drainWaiter: Waiter<void> | null;
  pumpRunning: boolean;
  readonly readQueue: Waiter<IteratorResult<Result<unknown, unknown>, void>>[];
}

export interface DeferredInternal {
  readonly background: BackgroundSink;
  state: 'pending' | 'fulfilled' | 'rejected';
  value: unknown;
  reason: unknown;
  readCount: number;
  anchored: boolean;
  panicRouted: boolean;
  ownerSet: Set<DeferredInternal> | null;
  creatorSet: Set<DeferredInternal> | null;
  readonly waiters: Waiter<unknown>[];
  anchorWaiter: Waiter<void> | null;
}

export class DeferredSink {
  readonly items = new Set<DeferredInternal>();
  anchored = false;
  #forwardTo: DeferredSink | null = null;

  resolve(): DeferredSink {
    let current: DeferredSink = this;
    while (current.#forwardTo !== null) current = current.#forwardTo;
    return current;
  }

  transferTo(destination: DeferredSink): void {
    const target = destination.resolve();
    if (target.anchored) {
      this.anchorAll();
    } else {
      for (const deferred of this.items) {
        target.items.add(deferred);
        deferred.ownerSet = target.items;
      }
      this.items.clear();
    }
    this.#forwardTo = target;
  }

  anchorAll(): void {
    this.anchored = true;
    for (const deferred of this.items) anchorManagedDeferred(deferred);
    this.items.clear();
  }
}

const streamInternals = new WeakMap<object, StreamInternal>();
const deferredInternals = new WeakMap<object, DeferredInternal>();

export const isManagedStream = (value: unknown): value is ManagedStream<unknown, unknown> =>
  typeof value === 'object' && value !== null && streamInternals.has(value);
export const isDeferred = (value: unknown): value is Deferred<unknown> =>
  typeof value === 'object' && value !== null && deferredInternals.has(value);
export const getStreamInternal = (stream: unknown): StreamInternal | undefined =>
  typeof stream === 'object' && stream !== null ? streamInternals.get(stream) : undefined;
export const getDeferredInternal = (deferred: unknown): DeferredInternal | undefined =>
  typeof deferred === 'object' && deferred !== null ? deferredInternals.get(deferred) : undefined;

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
          if (internal.strict) deepFreeze(item);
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
  owner: HandleOwner,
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
  registerStreamHandleObject(handle);
  const internal: StreamInternal = {
    strict: owner.strict,
    iterator,
    producerLifecycle,
    background: owner.background,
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

export const discardManagedStream = (owner: HandleOwner, internal: StreamInternal, strict: boolean): void => {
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

export const openManagedStream = <T, E>(owner: HandleOwner, stream: ManagedStream<T, E>): StreamCursor<T, E> => {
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

export const transferStreamOwnership = (fromOwner: HandleOwner, toOwner: HandleOwner, internal: StreamInternal): void => {
  if (internal.owner !== fromOwner) throw new Error('Cannot transfer ManagedStream: caller does not hold custody');
  if (internal.state !== 'unopened') {
    throw new Error(`Cannot transfer ManagedStream in "${internal.state}" state: only unopened streams may transfer`);
  }
  fromOwner.ownedStreams.delete(internal);
  internal.owner = toOwner;
  toOwner.ownedStreams.add(internal);
};

const settleDeferred = (internal: DeferredInternal, okFlag: boolean, payload: unknown): void => {
  internal.state = okFlag ? 'fulfilled' : 'rejected';
  if (okFlag) {
    internal.value = payload;
    // Fulfilled deferreds never panic; drop tracking references immediately so
    // long-lived calls and streams never retain fulfilled values.
    internal.ownerSet?.delete(internal);
    internal.ownerSet = null;
    internal.creatorSet?.delete(internal);
    internal.creatorSet = null;
  } else {
    internal.reason = payload;
  }

  for (const waiter of internal.waiters.splice(0)) {
    if (okFlag) waiter.resolve(payload);
    else waiter.reject(payload);
  }

  const anchor = internal.anchorWaiter;
  internal.anchorWaiter = null;
  if (anchor === null) return;
  if (!okFlag && internal.readCount === 0 && !internal.panicRouted) {
    internal.panicRouted = true;
    anchor.reject(payload);
  } else {
    anchor.resolve();
  }
};

export const createManagedDeferred = <T, Scope>(
  owner: HandleOwner,
  factory: (scope: Scope) => T | Promise<T>,
  producerScope: Scope,
  producerLifecycle: ProducerLifecycle,
): Deferred<T> => {
  const handle = new DeferredHandle() as unknown as Deferred<T>;
  const activeSink = owner.deferredSink?.resolve() ?? null;
  const ownerSet = activeSink !== null && !activeSink.anchored ? activeSink.items : null;
  const internal: DeferredInternal = {
    background: owner.background,
    state: 'pending',
    value: undefined,
    reason: undefined,
    readCount: 0,
    anchored: false,
    panicRouted: false,
    ownerSet,
    creatorSet: owner.createdDeferreds,
    waiters: [],
    anchorWaiter: null,
  };
  deferredInternals.set(handle, internal);
  owner.createdDeferreds.add(internal);
  ownerSet?.add(internal);

  const finishFulfill = (value: unknown): void => {
    try {
      producerLifecycle.checkNormalExit();
      if (owner.strict) deepFreeze(value);
    } catch (error) {
      producerLifecycle.cleanupAbnormalExit();
      settleDeferred(internal, false, error);
      return;
    }
    settleDeferred(internal, true, value);
  };

  let raw: T | Promise<T>;
  let thenFn: unknown;
  try {
    raw = factory(producerScope);
    thenFn = (typeof raw === 'object' && raw !== null) || typeof raw === 'function'
      ? (raw as { then?: unknown }).then
      : undefined;
  } catch (error) {
    producerLifecycle.cleanupAbnormalExit();
    settleDeferred(internal, false, error);
    return handle;
  }

  if (typeof thenFn !== 'function') {
    finishFulfill(raw);
    return handle;
  }

  Promise.resolve(raw).then(finishFulfill, error => {
    producerLifecycle.cleanupAbnormalExit();
    settleDeferred(internal, false, error);
  });
  return handle;
};

export const readManagedDeferred = <T>(deferred: Deferred<T>): Promise<T> => {
  const internal = getDeferredInternal(deferred);
  if (internal === undefined) throw new Error('Invalid Deferred handle');
  internal.readCount += 1;
  if (internal.state === 'fulfilled') return Promise.resolve(internal.value as T);
  if (internal.state === 'rejected') return Promise.reject(internal.reason);
  return new Promise<T>((resolve, reject) => {
    internal.waiters.push({ resolve: resolve as (value: unknown) => void, reject });
  });
};

export const anchorManagedDeferred = (internal: DeferredInternal): void => {
  internal.ownerSet?.delete(internal);
  internal.ownerSet = null;
  if (internal.state === 'fulfilled') {
    internal.anchored = true;
    return;
  }
  if (internal.state === 'rejected') {
    internal.anchored = true;
    if (internal.readCount === 0 && !internal.panicRouted) {
      internal.panicRouted = true;
      internal.background.submitBackground(Promise.reject(internal.reason), 'unread-deferred');
    }
    return;
  }
  if (internal.anchored) return;
  internal.anchored = true;
  const anchorPromise = new Promise<void>((resolve, reject) => {
    internal.anchorWaiter = { resolve, reject };
  });
  internal.background.submitBackground(anchorPromise, 'pending-deferred');
};

export interface DiscoveredHandles {
  readonly streams: Set<StreamInternal>;
  readonly rawObjects: Set<object>;
}

export const EMPTY_DISCOVERED_HANDLES: DiscoveredHandles = { streams: new Set(), rawObjects: new Set() };

const classifyHandle = (candidate: unknown, out: DiscoveredHandles): boolean => {
  const stream = getStreamInternal(candidate);
  if (stream !== undefined) {
    out.streams.add(stream);
    out.rawObjects.add(candidate as object);
    return true;
  }
  return getDeferredInternal(candidate) !== undefined;
};

export const discoverHandles = (facts: Record<string, unknown>, extractors: ExtractorMap): DiscoveredHandles => {
  const out: DiscoveredHandles = { streams: new Set(), rawObjects: new Set() };
  for (const key of Object.keys(facts)) {
    const value = facts[key];
    if (value === null || value === undefined || classifyHandle(value, out)) continue;

    const extracted = extractors.get(key)?.(value);
    if (extracted === null || extracted === undefined) continue;
    for (const item of Array.isArray(extracted) ? extracted : [extracted]) {
      if (item !== null && item !== undefined && !classifyHandle(item, out)) {
        throw new Error(`HandleExtractor for key "${key}" returned a non-handle value`);
      }
    }
  }
  return out;
};

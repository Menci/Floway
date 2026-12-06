import type { BackgroundSink } from './lifecycle.ts';

declare const FUTURE_BRAND: unique symbol;

export interface Future<out T> {
  readonly [FUTURE_BRAND]: { readonly value: T };
  read(): Promise<T>;
}

export interface FutureOwner {
  readonly createdFutures: Set<FutureInternal>;
  readonly futureSink: FutureSink | null;
  readonly background: BackgroundSink;
  readonly assertValue: ((value: unknown) => void) | null;
}

interface Waiter<T> {
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

export interface FutureInternal {
  readonly background: BackgroundSink;
  state: 'pending' | 'fulfilled' | 'rejected';
  value: unknown;
  reason: unknown;
  readCount: number;
  anchored: boolean;
  panicRouted: boolean;
  ownerSet: Set<FutureInternal> | null;
  creatorSet: Set<FutureInternal> | null;
  readonly waiters: Waiter<unknown>[];
  anchorWaiter: Waiter<void> | null;
}

const futureInternals = new WeakMap<object, FutureInternal>();

export const isFuture = (value: unknown): value is Future<unknown> =>
  typeof value === 'object' && value !== null && futureInternals.has(value);

const readFuture = <T>(future: object): Promise<T> => {
  const internal = futureInternals.get(future);
  if (internal === undefined) throw new Error('Invalid Future handle');
  internal.readCount += 1;
  if (internal.state === 'fulfilled') return Promise.resolve(internal.value as T);
  if (internal.state === 'rejected') return Promise.reject(internal.reason);
  return new Promise<T>((resolve, reject) => {
    internal.waiters.push({ resolve: resolve as (value: unknown) => void, reject });
  });
};

class FutureHandle<T> implements Future<T> {
  declare readonly [FUTURE_BRAND]: { readonly value: T };
  constructor() { Object.freeze(this); }
  get [Symbol.toStringTag](): string { return 'Future'; }
  read(): Promise<T> { return readFuture<T>(this); }
}

export class FutureSink {
  readonly items = new Set<FutureInternal>();
  anchored = false;
  #forwardTo: FutureSink | null = null;

  resolve(): FutureSink {
    let current: FutureSink = this;
    while (current.#forwardTo !== null) current = current.#forwardTo;
    return current;
  }

  transferTo(destination: FutureSink): void {
    const target = destination.resolve();
    if (target.anchored) {
      this.anchorAll();
    } else {
      for (const future of this.items) {
        target.items.add(future);
        future.ownerSet = target.items;
      }
      this.items.clear();
    }
    this.#forwardTo = target;
  }

  anchorAll(): void {
    this.anchored = true;
    for (const future of this.items) anchorFuture(future);
    this.items.clear();
  }
}

const settleFuture = (internal: FutureInternal, okFlag: boolean, payload: unknown): void => {
  internal.state = okFlag ? 'fulfilled' : 'rejected';
  if (okFlag) {
    internal.value = payload;
    // Fulfilled futures never reject; drop tracking references immediately so
    // long-lived calls and streams never retain settled values.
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

export const createFuture = <T>(
  owner: FutureOwner,
  source: Promise<T> | (() => T | Promise<T>),
): Future<T> => {
  const handle = new FutureHandle<T>();
  const activeSink = owner.futureSink?.resolve() ?? null;
  const ownerSet = activeSink !== null && !activeSink.anchored ? activeSink.items : null;
  const internal: FutureInternal = {
    background: owner.background,
    state: 'pending',
    value: undefined,
    reason: undefined,
    readCount: 0,
    anchored: false,
    panicRouted: false,
    ownerSet,
    creatorSet: owner.createdFutures,
    waiters: [],
    anchorWaiter: null,
  };
  futureInternals.set(handle, internal);
  owner.createdFutures.add(internal);
  ownerSet?.add(internal);

  const finishFulfill = (value: unknown): void => {
    try {
      owner.assertValue?.(value);
    } catch (error) {
      settleFuture(internal, false, error);
      return;
    }
    settleFuture(internal, true, value);
  };

  let raw: T | Promise<T>;
  if (typeof source === 'function') {
    try {
      raw = source();
    } catch (error) {
      settleFuture(internal, false, error);
      return handle;
    }
  } else {
    raw = source;
  }

  const thenFn = (typeof raw === 'object' && raw !== null) || typeof raw === 'function'
    ? (raw as { then?: unknown }).then
    : undefined;
  if (typeof thenFn !== 'function') {
    finishFulfill(raw);
    return handle;
  }

  Promise.resolve(raw).then(finishFulfill, error => {
    settleFuture(internal, false, error);
  });
  return handle;
};

export const anchorFuture = (internal: FutureInternal): void => {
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
      internal.background.submitBackground(Promise.reject(internal.reason), 'unread-future');
    }
    return;
  }
  if (internal.anchored) return;
  internal.anchored = true;
  const anchorPromise = new Promise<void>((resolve, reject) => {
    internal.anchorWaiter = { resolve, reject };
  });
  internal.background.submitBackground(anchorPromise, 'unread-future');
};

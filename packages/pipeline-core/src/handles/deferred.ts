import type { BackgroundSink, ProducerLifecycle } from '../lifecycle.ts';

declare const DEFERRED_BRAND: unique symbol;

export interface Deferred<out T> {
  readonly [DEFERRED_BRAND]: { readonly value: T };
}

export interface DeferredOwner {
  readonly createdDeferreds: Set<DeferredInternal>;
  readonly deferredSink: DeferredSink | null;
  readonly background: BackgroundSink;
  readonly assertValue: ((value: unknown) => void) | null;
}

interface Waiter<T> {
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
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

class DeferredHandle {
  constructor() { Object.freeze(this); }
  get [Symbol.toStringTag](): string { return 'Deferred'; }
}

const deferredInternals = new WeakMap<object, DeferredInternal>();

export const isDeferred = (value: unknown): value is Deferred<unknown> =>
  typeof value === 'object' && value !== null && deferredInternals.has(value);

export const getDeferredInternal = (deferred: unknown): DeferredInternal | undefined =>
  typeof deferred === 'object' && deferred !== null ? deferredInternals.get(deferred) : undefined;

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
  owner: DeferredOwner,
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
      owner.assertValue?.(value);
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

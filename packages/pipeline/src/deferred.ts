import { Resource } from './custody.ts';
import type { Custody } from './custody.ts';
import { freeze, isObject } from './facts.ts';
import type { Deferred } from './values.ts';

const toNativePromise = (work: unknown): Promise<unknown> => {
  if (!isObject(work)) {
    throw new TypeError('A pipeline deferred factory must return a Promise');
  }
  if (work instanceof Promise) return work;
  const then: unknown = (work as { then?: unknown }).then;
  if (typeof then !== 'function') {
    throw new TypeError('A pipeline deferred factory must return a Promise');
  }
  return new Promise((resolve, reject) => {
    (then as (onFulfilled: (value: unknown) => void, onRejected: (reason: unknown) => void) => unknown)
      .call(work, resolve, reject);
  });
};

export class DeferredResource extends Resource<Deferred<unknown>> {
  #value: Promise<unknown> | undefined;

  constructor(holder: Custody, work: unknown, exit: (normal: boolean, thrown?: unknown) => void) {
    const promise = toNativePromise(work);
    super('deferred', holder);
    const settled = promise.then(value => {
      try {
        freeze(value);
      } catch (error) {
        exit(false, error);
        throw error;
      }
      exit(true);
      return value;
    }, (error: unknown) => {
      exit(false, error);
      throw error;
    });
    // Suppress unhandled rejections only while the deferred remains unopened in custody.
    void settled.catch(() => undefined);
    this.#value = settled;
  }

  read(holder: Custody): Promise<unknown> {
    this.open(holder);
    this.release();
    // Derive a fresh promise without an internal catch so unawaited rejections surface.
    return this.#takeValue().then(value => value);
  }

  protected async drain(): Promise<void> {
    await this.#takeValue();
  }

  #takeValue(): Promise<unknown> {
    const value = this.#value;
    if (!value) throw new Error('The deferred value was already released');
    this.#value = undefined;
    return value;
  }
}

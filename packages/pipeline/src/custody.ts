import type { HandlePathSpec } from './facts.ts';
import type { Facts, Handle } from './values.ts';

const resources = new WeakMap<object, Resource>();

const isObjectValue = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

const ownDataProperty = (target: object, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
};

export abstract class Resource<H extends Handle = Handle> {
  readonly handle = Object.freeze({}) as H;
  #holder: Custody | undefined;
  #opened = false;
  #discarded = false;

  protected constructor(readonly kind: 'stream' | 'deferred', holder: Custody) {
    this.#holder = holder;
    resources.set(this.handle, this);
    holder.add(this);
  }

  get discarded(): boolean { return this.#discarded; }
  get autoDrainOnExit(): boolean { return false; }

  heldBy(holder: Custody): boolean { return this.#holder === holder; }

  checkHolder(holder: Custody): void {
    if (!this.heldBy(holder)) throw new Error(`Cannot access a ${this.kind} without custody`);
  }

  checkTransfer(from: Custody): void {
    this.checkHolder(from);
    if (this.#opened) throw new Error(`Cannot transfer an opened ${this.kind}`);
  }

  transfer(to: Custody): void {
    this.release();
    this.#holder = to;
    to.add(this);
  }

  open(holder: Custody): void {
    this.checkHolder(holder);
    if (this.#opened) throw new Error(`Cannot open a ${this.kind} twice`);
    this.#opened = true;
  }

  release(): void {
    this.#holder?.remove(this);
    this.#holder = undefined;
  }

  discard(holder: Custody): Promise<void> {
    this.checkHolder(holder);
    this.#discarded = true;
    this.release();
    return this.drain();
  }

  protected abstract drain(): Promise<void>;
}

export const resourceOf = (handle: object): Resource | undefined => resources.get(handle);

export const requireResource = (handle: Handle): Resource => {
  const resource = resourceOf(handle);
  if (!resource) throw new TypeError('Expected a pipeline stream or deferred handle');
  return resource;
};

export const resourcesIn = (facts: Facts, handlePaths: HandlePathSpec): Set<Resource> => {
  const found = new Set<Resource>();
  for (const key of Object.getOwnPropertyNames(facts)) {
    const value = ownDataProperty(facts, key);
    if (!isObjectValue(value)) continue;
    const direct = resourceOf(value);
    if (direct) {
      found.add(direct);
      continue;
    }
    const paths = handlePaths.paths.get(key);
    if (!paths) continue;
    for (const segments of paths) {
      let current: unknown = value;
      for (const segment of segments) {
        if (!isObjectValue(current)) {
          current = undefined;
          break;
        }
        current = ownDataProperty(current, segment);
      }
      if (isObjectValue(current)) {
        const nested = resourceOf(current);
        if (nested) found.add(nested);
      }
    }
  }
  return found;
};

export class Custody {
  readonly #held = new Set<Resource>();

  get size(): number { return this.#held.size; }

  add(resource: Resource): void { this.#held.add(resource); }
  remove(resource: Resource): void { this.#held.delete(resource); }

  checkTransfer(resources: ReadonlySet<Resource>): void {
    for (const resource of resources) resource.checkTransfer(this);
  }

  transfer(resources: ReadonlySet<Resource>, destination: Custody): void {
    this.checkTransfer(resources);
    for (const resource of resources) resource.transfer(destination);
  }

  unfulfilledCount(excluding?: ReadonlySet<Resource>): number {
    let count = 0;
    for (const resource of this.#held) {
      if (excluding?.has(resource)) continue;
      if (resource.autoDrainOnExit) continue;
      count += 1;
    }
    return count;
  }

  discard(resource: Resource, waitUntil: (work: Promise<unknown>) => void): void {
    waitUntil(resource.discard(this));
  }

  drainAutoDrainable(
    waitUntil: (work: Promise<unknown>) => void,
    excluding?: ReadonlySet<Resource>,
  ): void {
    for (const resource of [...this.#held]) {
      if (excluding?.has(resource)) continue;
      if (resource.autoDrainOnExit) this.discard(resource, waitUntil);
    }
  }

  discardResources(resources: Iterable<Resource>, waitUntil: (work: Promise<unknown>) => void): void {
    for (const resource of resources) {
      if (resource.heldBy(this)) this.discard(resource, waitUntil);
    }
  }

  discardHeld(waitUntil: (work: Promise<unknown>) => void): void {
    for (const resource of [...this.#held]) this.discard(resource, waitUntil);
  }
}

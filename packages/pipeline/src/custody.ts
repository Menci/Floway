import { isObject, ownDataProperty } from './facts.ts';
import type { HandleTree, HandleTreeNode } from './facts.ts';
import type { Facts, Handle } from './values.ts';

const resources = new WeakMap<object, Resource>();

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

const collectTreeResources = (value: unknown, node: HandleTreeNode, found: Set<Resource>): void => {
  if (!isObject(value)) return;
  if (node === true) {
    const nested = resourceOf(value);
    if (nested) found.add(nested);
    return;
  }
  for (const [segment, child] of node) {
    const next = ownDataProperty(value, segment);
    if (next !== undefined) collectTreeResources(next, child, found);
  }
};

export const resourcesIn = (facts: Facts, handles: HandleTree): Set<Resource> => {
  const found = new Set<Resource>();
  for (const key of Object.getOwnPropertyNames(facts)) {
    const value = ownDataProperty(facts, key);
    if (!isObject(value)) continue;
    const direct = resourceOf(value);
    if (direct) {
      found.add(direct);
      continue;
    }
    const node = handles.get(key);
    if (node !== undefined) collectTreeResources(value, node, found);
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
    const work = resource.discard(this);
    try {
      waitUntil(work);
    } catch (error) {
      // Suppress unhandledRejection if waitUntil throws before attaching a rejection handler.
      void work.catch(() => undefined);
      throw error;
    }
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

  discardHeld(waitUntil: (work: Promise<unknown>) => void, suppressErrors = false): void {
    let firstError: unknown = undefined;
    let hasError = false;
    for (const resource of [...this.#held]) {
      try {
        this.discard(resource, waitUntil);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
      }
    }
    if (hasError && !suppressErrors) throw firstError;
  }
}

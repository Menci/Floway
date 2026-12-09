declare const RESOURCE_BRAND: unique symbol;

// `Resource<T>` is the sole linear custody abstraction in `pipeline-core`.
// Stage boundaries carry strictly two kinds of values: synchronous immutable
// data or a linear `Resource<T>`. Never add `Stream`, `Result`, `Future`, or
// `Deferred` to the kernel — stream semantics layer above `Resource<T>` in
// `@floway-dev/pipeline`, and post-stream side effects run via `scope.detach`
// inside the owning stage rather than as cross-stage async handles.
export interface Resource<out T> {
  readonly [RESOURCE_BRAND]: () => T;
}

export interface ResourceControl {
  readonly finish: () => void;
  readonly fail: () => void;
  readonly settle: () => void;
}

export interface ResourceSetupContext<ChildScope> {
  readonly scope: ChildScope;
  readonly control: ResourceControl;
  readonly assertValue: ((value: unknown) => void) | null;
}

export interface ResourceSetupResult<T> {
  readonly open: (discard: () => void) => T;
  readonly dispose: () => void | Promise<void>;
}

export interface ResourceInit<T, ChildScope = unknown> {
  readonly move?: readonly Resource<unknown>[];
  readonly setup: (context: ResourceSetupContext<ChildScope>) => ResourceSetupResult<T>;
}

export type CarriedResources =
  | Resource<unknown>
  | readonly (Resource<unknown> | null | undefined)[]
  | null
  | undefined;

export interface ResourceOwner {
  readonly ownedResources: Set<ResourceInternal>;
  readonly submitDispose: (promise: Promise<unknown>) => void;
  readonly assertValue: ((value: unknown) => void) | null;
}

export interface ChildScopeLifecycle {
  readonly checkNormalExit: () => void;
  readonly cleanupAbnormalExit: () => void;
}

export type ResourceStatus = 'unopened' | 'opened' | 'settled' | 'released' | 'discarded';

export interface ResourceInternal {
  readonly submitDispose: (promise: Promise<unknown>) => void;
  readonly openFn: (discard: () => void) => unknown;
  readonly disposeFn: () => void | Promise<void>;
  readonly cleanupChildIfOpen: () => void;
  owner: ResourceOwner | null;
  state: ResourceStatus;
  disposeRequested: boolean;
}

class ResourceHandle<T> implements Resource<T> {
  declare readonly [RESOURCE_BRAND]: () => T;
  constructor() { Object.freeze(this); }
  get [Symbol.toStringTag](): string { return 'Resource'; }
}

const resourceInternals = new WeakMap<object, ResourceInternal>();
const carriedResourcesMap = new WeakMap<object, readonly Resource<unknown>[]>();

export const isResource = (value: unknown): value is Resource<unknown> =>
  typeof value === 'object' && value !== null && resourceInternals.has(value);

export const getResourceInternal = (resource: unknown): ResourceInternal | undefined =>
  typeof resource === 'object' && resource !== null ? resourceInternals.get(resource) : undefined;

export const getCarriedResources = (value: object): readonly Resource<unknown>[] | undefined =>
  carriedResourcesMap.get(value);

// Explicit O(1) resource declaration for composite containers crossing a stage
// boundary (e.g. `carryResources(ok(stream), stream)`). Production discovery
// checks only top-level record keys and this WeakMap — never add production
// deep-BFS over business payloads, which may contain multi-MB JSON/media graphs.
// In assertions mode, bidirectional graph verification rejects both undeclared
// nested resources and phantom carried entries.
export const carryResources = <T extends object>(
  value: T,
  resources: CarriedResources,
): T => {
  if (typeof value !== 'object' || value === null) {
    throw new Error('carryResources target must be an object');
  }
  if (resources === null || resources === undefined) return value;

  const items = Array.isArray(resources) ? resources : [resources];
  const existing = carriedResourcesMap.get(value);
  const handles: Resource<unknown>[] = existing !== undefined ? [...existing] : [];
  const seen = new Set<object>(handles);

  for (const item of items) {
    if (item === null || item === undefined) continue;
    if (!isResource(item)) {
      throw new Error('Invalid Resource passed to carryResources');
    }
    if (!seen.has(item)) {
      seen.add(item);
      handles.push(item);
    }
  }

  if (handles.length > 0) {
    carriedResourcesMap.set(value, Object.freeze(handles));
  }
  return value;
};

const releaseCustody = (internal: ResourceInternal): void => {
  if (internal.state === 'discarded') return;
  internal.state = 'released';
  internal.owner?.ownedResources.delete(internal);
  internal.owner = null;
};

const startDispose = (internal: ResourceInternal): void => {
  if (internal.disposeRequested) return;
  internal.disposeRequested = true;

  let result: void | Promise<void>;
  try {
    result = internal.disposeFn();
  } catch (error) {
    internal.cleanupChildIfOpen();
    internal.submitDispose(Promise.reject(error));
    return;
  }

  const thenFn = (typeof result === 'object' && result !== null) || typeof result === 'function'
    ? (result as { then?: unknown }).then
    : undefined;
  if (typeof thenFn !== 'function') {
    internal.cleanupChildIfOpen();
    return;
  }

  const tracked = Promise.resolve(result).finally(() => {
    internal.cleanupChildIfOpen();
  });
  internal.submitDispose(tracked);
};

export const createResource = <T, ChildScope>(
  owner: ResourceOwner,
  setup: (context: ResourceSetupContext<ChildScope>) => ResourceSetupResult<T>,
  childScope: ChildScope,
  childLifecycle: ChildScopeLifecycle,
): Resource<T> => {
  let childClosed = false;
  let internal: ResourceInternal | null = null;

  const cleanupChildIfOpen = (): void => {
    if (childClosed) return;
    childClosed = true;
    childLifecycle.cleanupAbnormalExit();
  };

  const control: ResourceControl = {
    finish: () => {
      if (!childClosed) {
        childLifecycle.checkNormalExit();
        childClosed = true;
      }
      if (internal !== null) releaseCustody(internal);
    },
    fail: () => {
      childClosed = true;
      childLifecycle.cleanupAbnormalExit();
      if (internal !== null) releaseCustody(internal);
    },
    settle: () => {
      if (internal !== null && (internal.state === 'opened' || internal.state === 'unopened')) {
        internal.state = 'settled';
      }
    },
  };

  let hooks: ResourceSetupResult<T>;
  try {
    hooks = setup({ scope: childScope, control, assertValue: owner.assertValue });
  } catch (error) {
    childClosed = true;
    childLifecycle.cleanupAbnormalExit();
    throw error;
  }

  const handle = new ResourceHandle<T>();
  internal = {
    submitDispose: owner.submitDispose,
    openFn: hooks.open,
    disposeFn: hooks.dispose,
    cleanupChildIfOpen,
    owner,
    state: 'unopened',
    disposeRequested: false,
  };
  resourceInternals.set(handle, internal);
  owner.ownedResources.add(internal);
  return handle;
};

// Custody failures must fail loudly. Explicit `scope.discard` (`strict: true`)
// throws on invalid or double discard rather than silently no-oping; only the
// handle-level soft discard passed to `open()` (`strict: false`, e.g.
// `reader.discard()`) is idempotent after custody has already ended. If a
// caller trips on strict custody checks, fix the caller's lifecycle rather than
// weakening this guard.
export const discardResource = (owner: ResourceOwner, internal: ResourceInternal, strict: boolean): void => {
  if (strict) {
    if (
      internal.owner !== owner
      || (internal.state !== 'unopened' && internal.state !== 'opened' && internal.state !== 'settled')
    ) {
      throw new Error('Cannot discard Resource: holder does not hold active custody');
    }
  } else {
    if (internal.owner !== owner) return;
    if (internal.state === 'released' || internal.state === 'discarded') {
      owner.ownedResources.delete(internal);
      internal.owner = null;
      return;
    }
  }
  owner.ownedResources.delete(internal);
  internal.owner = null;
  internal.state = 'discarded';
  startDispose(internal);
};

export const openResource = <T>(owner: ResourceOwner, resource: Resource<T>): T => {
  const internal = getResourceInternal(resource);
  if (internal === undefined) throw new Error('Invalid Resource handle');
  if (internal.owner !== owner || internal.state !== 'unopened') {
    throw new Error('Cannot open Resource: holder does not own unopened custody');
  }
  internal.state = 'opened';
  const softDiscard = (): void => {
    discardResource(owner, internal, false);
  };
  try {
    return internal.openFn(softDiscard) as T;
  } catch (error) {
    discardResource(owner, internal, false);
    throw error;
  }
};

export const transferResourceOwnership = (
  fromOwner: ResourceOwner,
  toOwner: ResourceOwner,
  internal: ResourceInternal,
): void => {
  if (internal.owner !== fromOwner) throw new Error('Cannot transfer Resource: holder does not hold custody');
  if (internal.state !== 'unopened') {
    throw new Error(`Cannot transfer Resource in "${internal.state}" state: only unopened resources may transfer`);
  }
  fromOwner.ownedResources.delete(internal);
  internal.owner = toOwner;
  toOwner.ownedResources.add(internal);
};

import { freezeAndVerifyOutbound, freezeValue } from './assertions.ts';
import { anchorFuture } from '../future.ts';
import type { FutureOwner, FutureSink } from '../future.ts';
import type { BackgroundSink } from '../lifecycle.ts';
import { discardResource, getCarriedResources, getResourceInternal } from '../resource.ts';
import type { ResourceInternal, ResourceOwner } from '../resource.ts';
import type { NormalizedSpec } from '../spec.ts';

export type CallKind = 'through' | 'into' | 'run';

export interface CallRecord {
  readonly kind: CallKind;
  readonly resProvides: NormalizedSpec | null;
  readonly resConsumes: readonly string[] | null;
  readonly futureSink: FutureSink;
  state: 'pending' | 'fulfilled' | 'rejected';
  discarded: boolean;
  // Populated only when `assertions` is enabled for open-set handoff verification.
  testAnswer: Record<string, unknown> | null;
  transferredResources: Set<ResourceInternal> | null;
  discardResolve: (() => void) | null;
  discardReject: ((reason: unknown) => void) | null;
}

export interface ScopeState extends ResourceOwner, FutureOwner {
  readonly assertions: boolean;
  readonly signal: AbortSignal;
  readonly activeCalls: Map<Promise<unknown>, CallRecord>;
  readonly callControllers: WeakMap<Promise<unknown>, AbortController>;
  closed: boolean;
}

const EMPTY_RESOURCES: ReadonlySet<ResourceInternal> = new Set();

export const createScopeState = (
  assertions: boolean,
  signal: AbortSignal,
  background: BackgroundSink,
  futureSink: FutureSink | null,
): ScopeState => ({
  assertions,
  assertValue: assertions ? freezeValue : null,
  signal,
  ownedResources: new Set(),
  createdFutures: new Set(),
  futureSink,
  background,
  activeCalls: new Map(),
  callControllers: new WeakMap(),
  closed: false,
});

export const assertScopeOpen = (state: ScopeState, op: string): void => {
  if (state.closed) throw new Error(`Cannot call ${op} on an exited or closed scope`);
};

const discoverResources = (values: Record<string, unknown>): Set<ResourceInternal> => {
  const resources = new Set<ResourceInternal>();
  for (const key of Object.keys(values)) {
    const value = values[key];
    if (typeof value !== 'object' || value === null) continue;
    const direct = getResourceInternal(value);
    if (direct !== undefined) {
      resources.add(direct);
      continue;
    }
    const carried = getCarriedResources(value);
    if (carried !== undefined) {
      for (const handle of carried) {
        const internal = getResourceInternal(handle);
        if (internal !== undefined) resources.add(internal);
      }
    }
  }
  return resources;
};

export const prepareOutbound = (owner: ScopeState, values: Record<string, unknown>): ReadonlySet<ResourceInternal> => {
  const discovered = !owner.assertions && owner.ownedResources.size === 0
    ? EMPTY_RESOURCES
    : discoverResources(values);

  for (const resource of discovered) {
    if (resource.owner !== owner) throw new Error('Cannot transfer Resource: holder does not hold custody');
    if (resource.state !== 'unopened') {
      throw new Error(`Cannot transfer Resource in "${resource.state}" state: only unopened resources may transfer`);
    }
  }
  if (owner.assertions) freezeAndVerifyOutbound(values);
  return discovered;
};

export const discardResources = (owner: ScopeState, resources: Iterable<ResourceInternal>): void => {
  for (const resource of resources) discardResource(owner, resource, false);
};

export const discardCallRecord = (owner: ScopeState, promise: Promise<unknown>, record: CallRecord): void => {
  owner.activeCalls.delete(promise);
  record.discarded = true;
  record.testAnswer = null;

  if (record.state === 'pending') {
    promise.then(undefined, () => {});
    const discardPromise = new Promise<void>((resolve, reject) => {
      record.discardResolve = resolve;
      record.discardReject = reject;
    });
    owner.background.submitBackground(discardPromise, 'discarded-call');
    return;
  }

  if (record.state === 'fulfilled') {
    if (record.transferredResources !== null) {
      discardResources(owner, record.transferredResources);
      record.transferredResources = null;
    }
    // A fulfilled `scope.run()` inside a stage or resource scope may have handed a
    // Future to its caller; transfer tracking upward so reading it later does
    // not double-report an unread rejection.
    if (record.kind === 'run' && owner.futureSink !== null) {
      record.futureSink.transferTo(owner.futureSink);
    } else {
      record.futureSink.anchorAll();
    }
  }
};

export const cleanupScopeAbnormalExit = (state: ScopeState): void => {
  state.closed = true;
  discardResources(state, [...state.ownedResources]);
  for (const [promise, record] of [...state.activeCalls.entries()]) discardCallRecord(state, promise, record);
  for (const future of state.createdFutures) anchorFuture(future);
  state.createdFutures.clear();
};

export const checkChildNormalExit = (state: ScopeState): void => {
  state.closed = true;
  if (state.activeCalls.size > 0) {
    throw new Error(`Resource scope exited with ${state.activeCalls.size} undiscarded child call(s)`);
  }
  for (const resource of [...state.ownedResources]) {
    if (resource.state === 'unopened' || resource.state === 'opened') {
      throw new Error('Resource scope exited with unfulfilled resource custody');
    }
    if (resource.state === 'settled') discardResource(state, resource, false);
  }
  const activeSink = state.futureSink?.resolve() ?? null;
  if (activeSink === null || activeSink.anchored) {
    for (const future of state.createdFutures) anchorFuture(future);
  }
  state.createdFutures.clear();
};

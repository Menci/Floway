import type { LogSink } from '../log.ts';
import {
  discardResource,
  getCarriedResources,
  getResourceInternal,
  transferResourceOwnership,
} from '../resource.ts';
import type { ResourceInternal, ResourceOwner } from '../resource.ts';
import type { BackgroundErrorSource } from '../scope.ts';
import type { NormalizedSpec } from '../spec.ts';
import { assertExactSpec, freezeAndVerifyOutbound, freezeValue } from './assertions.ts';

export type BackgroundSubmitter = (promise: Promise<unknown>, source: BackgroundErrorSource) => void;
export type CallKind = 'step' | 'branch' | 'run';

export interface StageResult {
  readonly response: Record<string, unknown>;
  readonly resourcesToTransfer: ReadonlySet<ResourceInternal>;
  readonly fromOwner: ScopeState;
}

// Lightweight tree node replacing per-hop `AbortSignal.any([caller, child])`.
// `AbortController` instances materialize lazily only on scopes whose callers
// read `scope.signal`, keeping propagation O(N) with zero `WeakRef` chaining.
export interface CancelNode {
  parent: CancelNode | null;
  children: Set<CancelNode> | null;
  aborted: boolean;
  hasReason: boolean;
  reason: unknown;
  controller: AbortController | null;
  externalSignal: AbortSignal | null;
  externalListener: (() => void) | null;
  leases: number;
}

// A node with a materialized `controller` must remain linked to its live parent
// after intermediate stages return (`releaseContinuation`) so subsequent
// ancestor `scope.cancel(call)` or parent signal aborts still propagate to any
// retained descendant `AbortSignal`. Ancestor `abortCancelNode` or
// `detachRootCancelNode` tears down the entire attached subtree.
const pruneCancelNode = (node: CancelNode): void => {
  let current: CancelNode | null = node;
  while (current !== null) {
    if (current.leases > 0 || current.controller !== null) return;
    if (current.children !== null && current.children.size > 0) return;
    const parent: CancelNode | null = current.parent;
    if (parent === null) {
      if (current.externalSignal !== null && current.externalListener !== null) {
        current.externalSignal.removeEventListener('abort', current.externalListener);
        current.externalListener = null;
      }
      return;
    }
    parent.children?.delete(current);
    current.parent = null;
    current = parent;
  }
};

export const abortCancelNode = (node: CancelNode, hasReason: boolean, reason: unknown): void => {
  if (node.aborted) return;
  node.aborted = true;
  node.hasReason = hasReason;
  node.reason = reason;
  const parent = node.parent;
  if (parent !== null) {
    parent.children?.delete(node);
    node.parent = null;
    pruneCancelNode(parent);
  }
  if (node.controller !== null) {
    if (hasReason) node.controller.abort(reason);
    else node.controller.abort();
  }
  if (node.children !== null) {
    const kids = [...node.children];
    node.children.clear();
    for (const child of kids) {
      child.parent = null;
      abortCancelNode(child, hasReason, reason);
    }
  }
};

export const createRootCancelNode = (externalSignal: AbortSignal): CancelNode => {
  const aborted = externalSignal.aborted;
  const node: CancelNode = {
    parent: null,
    children: null,
    aborted,
    hasReason: aborted,
    reason: aborted ? externalSignal.reason : undefined,
    controller: null,
    externalSignal,
    externalListener: null,
    leases: 1,
  };
  if (!aborted) {
    const onAbort = (): void => {
      node.externalListener = null;
      abortCancelNode(node, true, externalSignal.reason);
    };
    node.externalListener = onAbort;
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  return node;
};

export const detachRootCancelNode = (node: CancelNode): void => {
  if (node.externalSignal !== null && node.externalListener !== null) {
    node.externalSignal.removeEventListener('abort', node.externalListener);
    node.externalListener = null;
  }
  node.leases = 0;
  if (node.children !== null) {
    for (const child of node.children) child.parent = null;
    node.children.clear();
  }
};

const createChildCancelNode = (parent: CancelNode): CancelNode => {
  const node: CancelNode = {
    parent: parent.aborted ? null : parent,
    children: null,
    aborted: parent.aborted,
    hasReason: parent.hasReason,
    reason: parent.reason,
    controller: null,
    externalSignal: null,
    externalListener: null,
    leases: 1,
  };
  if (!parent.aborted) {
    (parent.children ??= new Set()).add(node);
  }
  return node;
};

export const retainCancelNode = (node: CancelNode): void => {
  node.leases += 1;
};

export const releaseCancelNode = (node: CancelNode): void => {
  node.leases -= 1;
  pruneCancelNode(node);
};

export const getCancelNodeSignal = (node: CancelNode): AbortSignal => {
  if (node.externalSignal !== null) return node.externalSignal;
  if (node.controller !== null) return node.controller.signal;
  const controller = new AbortController();
  if (node.aborted) {
    if (node.hasReason) controller.abort(node.reason);
    else controller.abort();
  }
  node.controller = controller;
  return controller.signal;
};

export interface CallRecord {
  readonly kind: CallKind;
  readonly cancelNode: CancelNode;
  readonly resProvides: NormalizedSpec | null;
  readonly resConsumes: readonly string[] | null;
  owner: CustodyState;
  state: 'pending' | 'fulfilled' | 'rejected';
  cancelled: boolean;
  // Populated only when `assertions` is enabled for open-set handoff verification.
  checkedResponse: Record<string, unknown> | null;
  transferredResources: Set<ResourceInternal> | null;
  cancelResolve: (() => void) | null;
  cancelReject: ((reason: unknown) => void) | null;
}

export interface CustodyState extends ResourceOwner {
  readonly assertions: boolean;
  readonly submitBackground: BackgroundSubmitter;
  // Single-call inline slot avoids allocating a `Map` on linear single-hop stages;
  // overflows into `activeCallsMap` only when a second concurrent call is active.
  singleCallPromise: Promise<unknown> | null;
  singleCallRecord: CallRecord | null;
  activeCallsMap: Map<Promise<unknown>, CallRecord> | null;
  closed: boolean;
}

export interface ScopeState extends CustodyState {
  readonly cancelNode: CancelNode;
  readonly onLog: LogSink | undefined;
}

const EMPTY_RESOURCES: ReadonlySet<ResourceInternal> = new Set();

export const createCustodyState = (
  assertions: boolean,
  submitBackground: BackgroundSubmitter,
): CustodyState => ({
  assertions,
  assertValue: assertions ? freezeValue : null,
  submitBackground,
  submitDispose: promise => submitBackground(promise, 'resource-dispose'),
  ownedResources: null,
  singleCallPromise: null,
  singleCallRecord: null,
  activeCallsMap: null,
  closed: false,
});

export const createScopeState = (
  assertions: boolean,
  cancelNode: CancelNode,
  submitBackground: BackgroundSubmitter,
  onLog: LogSink | undefined,
): ScopeState => ({
  ...createCustodyState(assertions, submitBackground),
  cancelNode,
  onLog,
});

export const getActiveCall = (state: CustodyState, promise: Promise<unknown>): CallRecord | undefined => {
  if (state.activeCallsMap !== null) return state.activeCallsMap.get(promise);
  return state.singleCallPromise === promise ? (state.singleCallRecord ?? undefined) : undefined;
};

const addActiveCall = (state: CustodyState, promise: Promise<unknown>, record: CallRecord): void => {
  if (state.activeCallsMap !== null) {
    state.activeCallsMap.set(promise, record);
    return;
  }
  if (state.singleCallPromise === null) {
    state.singleCallPromise = promise;
    state.singleCallRecord = record;
    return;
  }
  const map = new Map<Promise<unknown>, CallRecord>();
  map.set(state.singleCallPromise, state.singleCallRecord!);
  map.set(promise, record);
  state.singleCallPromise = null;
  state.singleCallRecord = null;
  state.activeCallsMap = map;
};

const deleteActiveCall = (state: CustodyState, promise: Promise<unknown>): void => {
  if (state.activeCallsMap !== null) {
    state.activeCallsMap.delete(promise);
    return;
  }
  if (state.singleCallPromise === promise) {
    state.singleCallPromise = null;
    state.singleCallRecord = null;
  }
};

export const activeCallCount = (state: CustodyState): number => {
  if (state.activeCallsMap !== null) return state.activeCallsMap.size;
  return state.singleCallPromise === null ? 0 : 1;
};

export const takeActiveCallEntries = (state: CustodyState): Array<[Promise<unknown>, CallRecord]> => {
  if (state.activeCallsMap !== null) return [...state.activeCallsMap.entries()];
  if (state.singleCallPromise !== null) return [[state.singleCallPromise, state.singleCallRecord!]];
  return [];
};

export const assertScopeOpen = (state: CustodyState, op: string): void => {
  if (state.closed) throw new Error(`Cannot call ${op} on an exited or closed scope`);
};

// Production outbound discovery scans only top-level keys via direct handles
// and explicit `carryResources` (O(1) when `ownedResources` is empty);
// exhaustive graph verification and freezing run under `assertions: true`.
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
  const discovered = !owner.assertions && (owner.ownedResources === null || owner.ownedResources.size === 0)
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

export const discardResources = (owner: CustodyState, resources: Iterable<ResourceInternal>): void => {
  for (const resource of resources) discardResource(owner, resource, false);
};

const createExternalChildCancelNode = (externalSignal: AbortSignal): CancelNode => {
  const root = createRootCancelNode(externalSignal);
  // Zero lease on the wrapper root so `pruneCancelNode` detaches the external
  // `abort` listener once `root.children` empties (on `abortCancelNode`, or on
  // `releaseCancelNode` when no node in the child subtree materialized `controller`).
  root.leases = 0;
  return createChildCancelNode(root);
};

export const launchChildCall = (
  caller: ScopeState,
  kind: CallKind,
  resProvides: NormalizedSpec | null,
  resConsumes: readonly string[] | null,
  executeChild: (childCancelNode: CancelNode) => Promise<StageResult>,
  validateRootResponseSpec?: NormalizedSpec,
  externalSignal?: AbortSignal,
): Promise<Record<string, unknown>> => {
  const childCancelNode = externalSignal !== undefined
    ? createExternalChildCancelNode(externalSignal)
    : createChildCancelNode(caller.cancelNode);

  let resolveCall!: (value: Record<string, unknown>) => void;
  let rejectCall!: (reason: unknown) => void;
  const callPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveCall = resolve;
    rejectCall = reject;
  });

  const record: CallRecord = {
    kind,
    cancelNode: childCancelNode,
    resProvides,
    resConsumes,
    owner: caller,
    state: 'pending',
    cancelled: false,
    checkedResponse: null,
    transferredResources: null,
    cancelResolve: null,
    cancelReject: null,
  };

  addActiveCall(caller, callPromise, record);

  const failCall = (error: unknown): void => {
    record.state = 'rejected';
    if (record.cancelled) record.cancelReject?.(error);
    rejectCall(error);
  };

  void executeChild(childCancelNode).then(result => {
    const owner = record.owner;
    if (validateRootResponseSpec !== undefined && owner.assertions) {
      try {
        assertExactSpec(result.response, validateRootResponseSpec, 'pipeline response');
      } catch (responseError) {
        discardResources(result.fromOwner, result.resourcesToTransfer);
        failCall(responseError);
        return;
      }
    }

    record.state = 'fulfilled';
    if (record.cancelled) {
      discardResources(result.fromOwner, result.resourcesToTransfer);
      record.cancelResolve?.();
      resolveCall(result.response);
      return;
    }

    if (result.resourcesToTransfer.size > 0) {
      const transferred = new Set<ResourceInternal>();
      for (const resource of result.resourcesToTransfer) {
        transferResourceOwnership(result.fromOwner, owner, resource);
        transferred.add(resource);
      }
      record.transferredResources = transferred;
    }
    if (owner.assertions && owner === caller) record.checkedResponse = result.response;
    resolveCall(result.response);
  }, failCall);

  return callPromise;
};

export const transferCallOwnership = (
  fromOwner: CustodyState,
  toOwner: CustodyState,
  promise: Promise<unknown>,
  record: CallRecord,
): void => {
  deleteActiveCall(fromOwner, promise);
  record.checkedResponse = null;
  record.owner = toOwner;
  addActiveCall(toOwner, promise, record);
  if (record.state === 'fulfilled' && record.transferredResources !== null) {
    for (const resource of record.transferredResources) {
      transferResourceOwnership(fromOwner, toOwner, resource);
    }
  }
};

// `cancelCallRecord` aborts the child `CancelNode` subtree before discarding
// any transferred resources and severs the dependency edge so background
// teardown panics route to `waitUntil` + `onBackgroundError` (`'cancelled-call'`),
// keeping winning sibling attempts and callers isolated.
export const cancelCallRecord = (owner: CustodyState, promise: Promise<unknown>, record: CallRecord): void => {
  deleteActiveCall(owner, promise);
  abortCancelNode(record.cancelNode, false, undefined);
  record.cancelled = true;
  record.checkedResponse = null;

  if (record.state === 'pending') {
    promise.then(undefined, () => {});
    const cancelPromise = new Promise<void>((resolve, reject) => {
      record.cancelResolve = resolve;
      record.cancelReject = reject;
    });
    owner.submitBackground(cancelPromise, 'cancelled-call');
    return;
  }

  if (record.state === 'fulfilled' && record.transferredResources !== null) {
    discardResources(owner, record.transferredResources);
    record.transferredResources = null;
  }
};

export const releaseContinuation = (owner: ScopeState, promise: Promise<unknown>, record: CallRecord): void => {
  deleteActiveCall(owner, promise);
  record.checkedResponse = null;
  releaseCancelNode(record.cancelNode);
};

export const hasUnfulfilledResource = (
  state: CustodyState,
  excluded?: ReadonlySet<ResourceInternal>,
): boolean => {
  if (state.ownedResources === null) return false;
  for (const resource of state.ownedResources) {
    if (excluded?.has(resource)) continue;
    if (resource.state === 'unopened' || resource.state === 'opened') return true;
  }
  return false;
};

export const settleOwnedResourcesOnExit = (
  state: CustodyState,
  errorPrefix: string,
  excluded?: ReadonlySet<ResourceInternal>,
): void => {
  if (state.ownedResources === null || state.ownedResources.size === 0) return;
  for (const resource of [...state.ownedResources]) {
    if (excluded?.has(resource)) continue;
    if (resource.state === 'unopened' || resource.state === 'opened') {
      throw new Error(`${errorPrefix} with unfulfilled resource custody`);
    }
    if (resource.state === 'settled') discardResource(state, resource, false);
  }
};

// Abort active child calls BEFORE discarding owned resources so leaf I/O
// producers observe `signal.aborted === true` synchronously before any
// resource `dispose()` runs.
export const cleanupScopeAbnormalExit = (state: CustodyState): void => {
  state.closed = true;
  for (const [promise, record] of takeActiveCallEntries(state)) cancelCallRecord(state, promise, record);
  if (state.ownedResources !== null && state.ownedResources.size > 0) {
    discardResources(state, [...state.ownedResources]);
  }
};

export const checkChildNormalExit = (
  state: CustodyState,
  errorPrefix: string,
): void => {
  state.closed = true;
  const remaining = activeCallCount(state);
  if (remaining > 0) {
    throw new Error(`${errorPrefix} with ${remaining} uncancelled child call(s)`);
  }
  settleOwnedResourcesOnExit(state, errorPrefix);
};

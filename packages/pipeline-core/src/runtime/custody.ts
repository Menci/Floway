import { assertExactSpec, freezeAndVerifyOutbound, freezeValue } from './assertions.ts';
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

export type BackgroundSubmitter = (promise: Promise<unknown>, source: BackgroundErrorSource) => void;
export type CallKind = 'step' | 'branch' | 'run';

export interface StageResult {
  readonly response: Record<string, unknown>;
  readonly resourcesToTransfer: ReadonlySet<ResourceInternal>;
  readonly fromOwner: ScopeState;
}

export interface CallRecord {
  readonly kind: CallKind;
  readonly controller: AbortController;
  readonly resProvides: NormalizedSpec | null;
  readonly resConsumes: readonly string[] | null;
  state: 'pending' | 'fulfilled' | 'rejected';
  cancelled: boolean;
  // Populated only when `assertions` is enabled for open-set handoff verification.
  checkedResponse: Record<string, unknown> | null;
  transferredResources: Set<ResourceInternal> | null;
  cancelResolve: (() => void) | null;
  cancelReject: ((reason: unknown) => void) | null;
}

export interface ScopeState extends ResourceOwner {
  readonly assertions: boolean;
  readonly signal: AbortSignal;
  readonly submitBackground: BackgroundSubmitter;
  readonly onLog: LogSink | undefined;
  readonly activeCalls: Map<Promise<unknown>, CallRecord>;
  closed: boolean;
}

const EMPTY_RESOURCES: ReadonlySet<ResourceInternal> = new Set();

export const createScopeState = (
  assertions: boolean,
  signal: AbortSignal,
  submitBackground: BackgroundSubmitter,
  onLog: LogSink | undefined,
): ScopeState => ({
  assertions,
  assertValue: assertions ? freezeValue : null,
  signal,
  submitBackground,
  submitDispose: promise => submitBackground(promise, 'resource-dispose'),
  onLog,
  ownedResources: new Set(),
  activeCalls: new Map(),
  closed: false,
});

export const assertScopeOpen = (state: ScopeState, op: string): void => {
  if (state.closed) throw new Error(`Cannot call ${op} on an exited or closed scope`);
};

// Production outbound discovery is O(top-level keys) via direct handles and
// explicit `carryResources` (and O(1) when `ownedResources.size === 0`). Never
// add deep object traversal, cloning, or value snapshotting on the production
// path — exhaustive verification runs strictly under `assertions: true`.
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

export const launchChildCall = (
  caller: ScopeState,
  kind: CallKind,
  resProvides: NormalizedSpec | null,
  resConsumes: readonly string[] | null,
  executeChild: (childSignal: AbortSignal) => Promise<StageResult>,
  validateRootResponseSpec?: NormalizedSpec,
): Promise<Record<string, unknown>> => {
  const controller = new AbortController();
  const childSignal = AbortSignal.any([caller.signal, controller.signal]);

  let resolveCall!: (value: Record<string, unknown>) => void;
  let rejectCall!: (reason: unknown) => void;
  const callPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveCall = resolve;
    rejectCall = reject;
  });

  const record: CallRecord = {
    kind,
    controller,
    resProvides,
    resConsumes,
    state: 'pending',
    cancelled: false,
    checkedResponse: null,
    transferredResources: null,
    cancelResolve: null,
    cancelReject: null,
  };

  caller.activeCalls.set(callPromise, record);

  const failCall = (error: unknown): void => {
    record.state = 'rejected';
    if (record.cancelled) record.cancelReject?.(error);
    rejectCall(error);
  };

  void executeChild(childSignal).then(result => {
    if (validateRootResponseSpec !== undefined && caller.assertions) {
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
        transferResourceOwnership(result.fromOwner, caller, resource);
        transferred.add(resource);
      }
      record.transferredResources = transferred;
    }
    if (caller.assertions) record.checkedResponse = result.response;
    resolveCall(result.response);
  }, failCall);

  return callPromise;
};

// `cancelCallRecord` aborts the child `AbortController` before discarding any
// transferred resources and severs the dependency edge so background teardown
// panics route to `waitUntil` + `onBackgroundError` (`'cancelled-call'`) and
// never contaminate a winning sibling attempt or caller.
export const cancelCallRecord = (owner: ScopeState, promise: Promise<unknown>, record: CallRecord): void => {
  owner.activeCalls.delete(promise);
  record.controller.abort();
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
  owner.activeCalls.delete(promise);
  record.checkedResponse = null;
};

export const hasUnfulfilledResource = (
  state: ScopeState,
  excluded?: ReadonlySet<ResourceInternal>,
): boolean => {
  for (const resource of state.ownedResources) {
    if (excluded?.has(resource)) continue;
    if (resource.state === 'unopened' || resource.state === 'opened') return true;
  }
  return false;
};

export const settleOwnedResourcesOnExit = (
  state: ScopeState,
  errorPrefix: string,
  excluded?: ReadonlySet<ResourceInternal>,
): void => {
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
export const cleanupScopeAbnormalExit = (state: ScopeState): void => {
  state.closed = true;
  for (const [promise, record] of [...state.activeCalls.entries()]) cancelCallRecord(state, promise, record);
  discardResources(state, [...state.ownedResources]);
};

export const checkChildNormalExit = (state: ScopeState): void => {
  state.closed = true;
  if (state.activeCalls.size > 0) {
    throw new Error(`Resource scope exited with ${state.activeCalls.size} uncancelled child call(s)`);
  }
  settleOwnedResourcesOnExit(state, 'Resource scope exited');
};

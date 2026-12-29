import { compiledInternals, edgeForTarget, getInternal } from '../graph/ir.ts';
import type {
  BoundBranchInternal,
  CompiledPipelineInternal,
  NormalizedBranchEdge,
  PipelineInternal,
  StepInternal,
} from '../graph/ir.ts';
import { createStageLogger } from '../log.ts';
import type { Logger } from '../log.ts';
import {
  createResource,
  discardResource,
  getResourceInternal,
  openResource,
  transferResourceOwnership,
} from '../resource.ts';
import type {
  ChildScopeLifecycle,
  Resource,
  ResourceInternal,
  ResourceSetupContext,
  ResourceSetupResult,
} from '../resource.ts';
import type {
  CallOptions,
  CoreHostScopeOptions,
  DetachedScope,
  DetachOptions,
  HostScope,
  RunCallOptions,
  Scope,
} from '../scope.ts';
import type { CompiledPipeline, NormalizedSpec } from '../spec.ts';
import { assertExactSpec, assertHandoff } from './assertions.ts';
import {
  activeCallCount,
  assertScopeOpen,
  cancelCallRecord,
  checkChildNormalExit,
  cleanupScopeAbnormalExit,
  createCustodyState,
  createRootCancelNode,
  createScopeState,
  detachRootCancelNode,
  discardResources,
  getActiveCall,
  getCancelNodeSignal,
  hasUnfulfilledResource,
  launchChildCall,
  prepareOutbound,
  releaseCancelNode,
  releaseContinuation,
  retainCancelNode,
  settleOwnedResourcesOnExit,
  takeActiveCallEntries,
  transferCallOwnership,
} from './custody.ts';
import type {
  BackgroundSubmitter,
  CallRecord,
  CancelNode,
  CustodyState,
  ScopeState,
  StageResult,
} from './custody.ts';

interface ContinuationContext {
  readonly pipeline: PipelineInternal;
  readonly stageIndex: number;
  readonly stage: StepInternal | BoundBranchInternal;
  readonly checkedRequest: Record<string, unknown> | null;
}

interface RunContext {
  readonly compiled: CompiledPipelineInternal;
  readonly services: unknown;
}

const projectPipelineRequest = (
  targetPipeline: PipelineInternal,
  req: Record<string, unknown>,
): Record<string, unknown> => {
  // Shallow-project onto the target pipeline's declared request keys so
  // outer keys cannot leak across a pipeline boundary.
  const projected: Record<string, unknown> = {};
  for (const key of targetPipeline.request.keys()) {
    if (Object.hasOwn(req, key)) projected[key] = req[key];
  }
  return projected;
};

const resolvePipelineEntry = (
  pipeline: PipelineInternal,
  stageIndex: number,
  req: Record<string, unknown>,
  projectInitial: boolean,
): {
  readonly pipeline: PipelineInternal;
  readonly stageIndex: number;
  readonly req: Record<string, unknown>;
} => {
  let resolvedPipeline = pipeline;
  let resolvedIndex = stageIndex;
  let resolvedReq = projectInitial ? projectPipelineRequest(resolvedPipeline, req) : req;
  while (resolvedIndex === resolvedPipeline.steps.length && resolvedPipeline.tail.kind === 'pipeline') {
    resolvedPipeline = resolvedPipeline.tail.target;
    resolvedIndex = 0;
    resolvedReq = projectPipelineRequest(resolvedPipeline, resolvedReq);
  }
  return { pipeline: resolvedPipeline, stageIndex: resolvedIndex, req: resolvedReq };
};

// Custody transfer (`moveResources` and `moveCalls`) is permitted exclusively
// when constructing a new `Resource` so the child scope starts fresh and
// inherits the exact `CancelNode` parent of any moved child calls.
export interface ResourceInit<T, ChildScope> {
  readonly moveResources?: readonly Resource<unknown>[];
  readonly moveCalls?: readonly Promise<unknown>[];
  readonly setup: (context: ResourceSetupContext<ChildScope>) => ResourceSetupResult<T>;
}

export type ResourceChildScopeOf<TScope extends Scope> =
  TScope extends HostScope ? Scope : TScope;

interface ScopeResourceBinding {
  readonly state: ScopeState;
  readonly buildChildScope: (childState: ScopeState) => unknown;
}

const scopeResourceBindings = new WeakMap<object, ScopeResourceBinding>();

interface MovedCustodyBatch {
  readonly resources: readonly ResourceInternal[];
  readonly calls: ReadonlyArray<{ readonly call: Promise<unknown>; readonly record: CallRecord }>;
}

const collectMovedCustody = (
  state: CustodyState,
  moveResources: readonly Resource<unknown>[] | undefined,
  moveCalls: readonly Promise<unknown>[] | undefined,
  opName: string,
): MovedCustodyBatch => {
  const resources: ResourceInternal[] = [];
  const seenResources = new Set<ResourceInternal>();
  if (moveResources !== undefined) {
    for (const item of moveResources) {
      const internal = getResourceInternal(item);
      if (internal === undefined) throw new Error(`Invalid Resource passed to ${opName} moveResources`);
      if (internal.owner !== state || internal.state !== 'unopened' || seenResources.has(internal)) {
        throw new Error('Cannot move Resource: holder does not own unopened custody');
      }
      seenResources.add(internal);
      resources.push(internal);
    }
  }

  const calls: Array<{ readonly call: Promise<unknown>; readonly record: CallRecord }> = [];
  if (moveCalls !== undefined && moveCalls.length > 0) {
    const seenCalls = new Set<Promise<unknown>>();
    for (const call of moveCalls) {
      if (seenCalls.has(call)) {
        throw new Error(`Cannot move call: duplicate call passed to ${opName} moveCalls`);
      }
      const record = getActiveCall(state, call);
      if (record === undefined) {
        throw new Error(`Invalid or already-cancelled call passed to ${opName} moveCalls`);
      }
      if (record.state === 'fulfilled' && record.transferredResources !== null) {
        for (const resource of record.transferredResources) {
          if (resource.owner !== state || resource.state !== 'unopened' || seenResources.has(resource)) {
            throw new Error('Cannot move call: holder does not own unopened custody of its returned resources');
          }
          seenResources.add(resource);
        }
      }
      seenCalls.add(call);
      calls.push({ call, record });
    }
  }

  return { resources, calls };
};

const applyMovedCustody = (
  fromOwner: CustodyState,
  toOwner: CustodyState,
  batch: MovedCustodyBatch,
): void => {
  for (const internal of batch.resources) transferResourceOwnership(fromOwner, toOwner, internal);
  for (const { call, record } of batch.calls) transferCallOwnership(fromOwner, toOwner, call, record);
};

// Package-internal Layer 1 -> Layer 2 SPI for unpulled resource disposal after
// caller teardown hooks run. Cancels active moved calls before discarding
// unopened moved resources so moved call subtrees abort synchronously before
// any resource `dispose()` runs, while leaving resources opened by the hook
// intact so `control.finish()` flags custody leaks.
export const cleanupRemainingMovedCustody = (
  scope: Scope,
  movedCalls: readonly Promise<unknown>[],
  movedResources: readonly Resource<unknown>[],
): void => {
  const binding = scopeResourceBindings.get(scope);
  if (binding === undefined) throw new Error('Invalid Scope passed to cleanupRemainingMovedCustody');
  const { state } = binding;
  for (const movedCall of movedCalls) {
    const record = getActiveCall(state, movedCall);
    if (record !== undefined) cancelCallRecord(state, movedCall, record);
  }
  for (const movedResource of movedResources) {
    const internal = getResourceInternal(movedResource);
    if (internal === undefined) throw new Error('Invalid Resource passed to cleanupRemainingMovedCustody');
    if (internal.owner === state && internal.state === 'unopened') {
      discardResource(state, internal, true);
    }
  }
};

// Package-internal Layer 1 -> Layer 2 SPI for constructing `Resource<T>`
// handles. Keeping raw resource creation off `Scope` and the public entrypoint
// restricts external callers to vetted Layer 2 primitives.
export const createScopedResource = <T, TScope extends Scope>(
  scope: TScope,
  init: ResourceInit<T, ResourceChildScopeOf<TScope>>,
): Resource<T> => {
  const binding = scopeResourceBindings.get(scope);
  if (binding === undefined) throw new Error('Invalid Scope passed to createScopedResource');

  const { state, buildChildScope } = binding;
  assertScopeOpen(state, 'createScopedResource');

  const batch = collectMovedCustody(state, init.moveResources, init.moveCalls, 'createScopedResource');

  retainCancelNode(state.cancelNode);
  let cancelLeaseHeld = true;
  const releaseChildCancelLease = (): void => {
    if (!cancelLeaseHeld) return;
    cancelLeaseHeld = false;
    releaseCancelNode(state.cancelNode);
  };
  const childState = createScopeState(state.assertions, state.cancelNode, state.submitBackground, state.onLog);
  const childScope = buildChildScope(childState) as ResourceChildScopeOf<TScope>;
  const lifecycle: ChildScopeLifecycle = {
    checkNormalExit: () => {
      try {
        checkChildNormalExit(childState, 'Resource scope exited');
      } finally {
        releaseChildCancelLease();
      }
    },
    cleanupAbnormalExit: () => {
      cleanupScopeAbnormalExit(childState);
      releaseChildCancelLease();
    },
  };
  applyMovedCustody(state, childState, batch);
  return createResource(state, init.setup, childScope, lifecycle);
};

const makeCustodyOperations = (state: CustodyState): Pick<Scope, 'open' | 'discard' | 'cancel'> => ({
  open: <T>(resource: Resource<T>): T => {
    assertScopeOpen(state, 'open');
    return openResource(state, resource);
  },
  discard: resource => {
    assertScopeOpen(state, 'discard');
    const internal = getResourceInternal(resource);
    if (internal === undefined) {
      throw new Error('Invalid Resource passed to discard');
    }
    discardResource(state, internal, true);
  },
  cancel: call => {
    assertScopeOpen(state, 'cancel');
    const record = getActiveCall(state, call);
    if (record === undefined) {
      throw new Error('Invalid or already-cancelled call passed to cancel');
    }
    cancelCallRecord(state, call, record);
  },
});

const makeScopeOperations = (state: ScopeState): Omit<Scope, 'signal'> => ({
  ...makeCustodyOperations(state),
  run: (pipeline, request, services, options?: RunCallOptions) => {
    assertScopeOpen(state, 'run');
    return startCompiledRun(state, pipeline, request, services, options);
  },
});

const createPlainScope = (state: ScopeState): Scope => {
  const scopeObj: Scope = {
    get signal(): AbortSignal {
      return getCancelNodeSignal(state.cancelNode);
    },
    ...makeScopeOperations(state),
  };
  scopeResourceBindings.set(scopeObj, { state, buildChildScope: createPlainScope });
  return scopeObj;
};

const buildStageScope = (
  state: ScopeState,
  runContext: RunContext,
  stageName: string,
  continuation: ContinuationContext | null,
): Record<string, unknown> => {
  let cachedLog: Logger | null = null;
  const getStageLog = (): Logger => {
    cachedLog ??= createStageLogger(stageName, state.onLog);
    return cachedLog;
  };

  const scopeObj: Record<string, unknown> = {
    get signal(): AbortSignal {
      return getCancelNodeSignal(state.cancelNode);
    },
    ...makeScopeOperations(state),
    services: runContext.services,
    get log(): Logger {
      return getStageLog();
    },
    detach: (
      worker: (services: unknown, log: Logger, detached: DetachedScope) => void | Promise<void>,
      options?: DetachOptions,
    ): void => {
      assertScopeOpen(state, 'detach');
      const batch = collectMovedCustody(state, options?.moveResources, options?.moveCalls, 'detach');
      const detachedState = createCustodyState(state.assertions, state.submitBackground);
      const detachedScope = makeCustodyOperations(detachedState);
      let armed = false;
      const work = Promise.resolve().then(async () => {
        if (!armed) return;
        try {
          await worker(runContext.services, getStageLog(), detachedScope);
          checkChildNormalExit(detachedState, 'Detached worker exited');
        } catch (error) {
          cleanupScopeAbnormalExit(detachedState);
          throw error;
        }
      });
      state.submitBackground(work, 'detached-worker');
      applyMovedCustody(state, detachedState, batch);
      armed = true;
    },
  };
  scopeResourceBindings.set(scopeObj, {
    state,
    buildChildScope: childState => buildStageScope(childState, runContext, stageName, continuation),
  });

  if (continuation !== null) {
    const bindCall = (
      callKind: 'step' | 'branch',
      label: string,
      reqProvides: NormalizedSpec,
      reqConsumes: readonly string[],
      resProvides: NormalizedSpec,
      resConsumes: readonly string[],
      targetPipeline: PipelineInternal,
      targetStageIndex: number,
    ) => (nextReq: Record<string, unknown>, options?: CallOptions<Record<string, unknown>>): Promise<Record<string, unknown>> => {
      assertScopeOpen(state, label);
      if (state.assertions) {
        assertHandoff(nextReq, continuation.checkedRequest!, reqProvides, reqConsumes, `stage "${continuation.stage.name}" ${label}()`);
      }
      const entry = resolvePipelineEntry(targetPipeline, targetStageIndex, nextReq, callKind === 'branch');
      const discovered = prepareOutbound(state, entry.req);
      let childRunContext = runContext;
      if (options?.services !== undefined) {
        if (!continuation.stage.allowsServiceProvides) {
          throw new Error(`Stage "${continuation.stage.name}" ${label}() cannot override services without declaring services.provides`);
        }
        childRunContext = {
          compiled: runContext.compiled,
          services: {
            ...(runContext.services as Record<string, unknown>),
            ...options.services,
          },
        };
      }
      return launchChildCall(state, callKind, resProvides, resConsumes, childCancelNode => executeStage(
        entry.pipeline,
        entry.stageIndex,
        entry.req,
        discovered,
        state,
        childCancelNode,
        childRunContext,
      ), undefined, options?.signal);
    };

    if (continuation.stage.kind === 'step') {
      scopeObj.next = bindCall(
        'step',
        'next',
        continuation.stage.request.provides,
        continuation.stage.request.consumes,
        continuation.stage.response.provides,
        continuation.stage.response.consumes,
        continuation.pipeline,
        continuation.stageIndex + 1,
      );
    } else {
      const targetMap = runContext.compiled.resolvedTargets.get(continuation.pipeline)!;
      const toObj: Record<
        string,
        (req: Record<string, unknown>, options?: CallOptions<Record<string, unknown>>) => Promise<Record<string, unknown>>
      > = {};
      for (const [targetKey, targetPipeline] of targetMap) {
        const edge: NormalizedBranchEdge = edgeForTarget(continuation.stage.edges, targetKey);
        toObj[targetKey] = bindCall(
          'branch',
          `to.${targetKey}`,
          edge.request.provides,
          edge.request.consumes,
          edge.response.provides,
          edge.response.consumes,
          targetPipeline,
          0,
        );
      }
      scopeObj.to = Object.freeze(toObj);
    }
  }

  return scopeObj;
};

const executeStage = async (
  pipeline: PipelineInternal,
  stageIndex: number,
  req: Record<string, unknown>,
  incomingResources: ReadonlySet<ResourceInternal>,
  fromOwner: ScopeState,
  cancelNode: CancelNode,
  runContext: RunContext,
): Promise<StageResult> => {
  const stage = stageIndex < pipeline.steps.length ? pipeline.steps[stageIndex]! : pipeline.tail;
  if (stage.kind === 'pipeline') {
    throw new Error(`Invariant broken: unresolved pipeline tail "${stage.name}" reached executeStage`);
  }
  const stageState = createScopeState(fromOwner.assertions, cancelNode, fromOwner.submitBackground, fromOwner.onLog);

  const continuation: ContinuationContext | null = stage.kind === 'terminal'
    ? null
    : { pipeline, stageIndex, stage, checkedRequest: fromOwner.assertions ? req : null };
  const stageScope = buildStageScope(stageState, runContext, stage.name, continuation);

  try {
    for (const resource of incomingResources) transferResourceOwnership(fromOwner, stageState, resource);

    const execution = stage.execute(req, stageScope);
    // The kernel clears the `req` binding before awaiting so this frame frees
    // request payloads immediately in production mode; resource factories and
    // detached callbacks complete this contract by capturing only the scalar
    // fields they need.
    req = undefined as never;
    const res = await execution;
    stageState.closed = true;

    let contPromise: Promise<unknown> | null = null;
    let cont: CallRecord | null = null;
    if (stageState.activeCallsMap !== null) {
      for (const [promise, record] of stageState.activeCallsMap) {
        if (record.kind === 'run') throw new Error(`Stage "${stage.name}" exited with an uncancelled scope.run() call`);
        if (record.state !== 'fulfilled') {
          throw new Error(`Stage "${stage.name}" exited with an uncancelled ${record.state} child call`);
        }
        if (cont !== null) {
          throw new Error(`Stage "${stage.name}" exited with ${stageState.activeCallsMap.size} uncancelled fulfilled continuations`);
        }
        contPromise = promise;
        cont = record;
      }
    } else if (stageState.singleCallPromise !== null) {
      const record = stageState.singleCallRecord!;
      if (record.kind === 'run') throw new Error(`Stage "${stage.name}" exited with an uncancelled scope.run() call`);
      if (record.state !== 'fulfilled') {
        throw new Error(`Stage "${stage.name}" exited with an uncancelled ${record.state} child call`);
      }
      contPromise = stageState.singleCallPromise;
      cont = record;
    }

    if (cont === null) {
      if (stage.kind === 'terminal') {
        if (stageState.assertions) assertExactSpec(res, stage.response, `terminal "${stage.name}" response`);
      } else {
        if (stage.shortCircuit === null) {
          throw new Error(`Stage "${stage.name}" returned without a shortCircuit declaration`);
        }
        if (stageState.assertions) assertExactSpec(res, stage.shortCircuit, `stage "${stage.name}" shortCircuit`);
      }
    } else if (stageState.assertions) {
      assertHandoff(res, cont.checkedResponse!, cont.resProvides!, cont.resConsumes!, `stage "${stage.name}" handoff`);
    }

    const discovered = prepareOutbound(stageState, res);
    settleOwnedResourcesOnExit(stageState, `Stage "${stage.name}" exited`, discovered);

    // Release the handed-off continuation only after outbound validation passes
    // so abnormal exit still cleans it up on throw.
    if (cont !== null) releaseContinuation(stageState, contPromise!, cont);

    return { response: res, resourcesToTransfer: discovered, fromOwner: stageState };
  } catch (error) {
    // Inside stages, `throw` unconditionally signals a panic (bug or broken
    // contract), while expected failures and caller aborts travel as `Result`
    // return values. Clean up abnormal custody and rethrow the original error
    // verbatim so panics surface intact to the host boundary.
    cleanupScopeAbnormalExit(stageState);
    throw error;
  }
};

const startCompiledRun = <Req, Res, S>(
  caller: ScopeState,
  pipeline: CompiledPipeline<Req, Res, S>,
  request: Req,
  services: S,
  options?: RunCallOptions,
): Promise<Res> => {
  const compiled = getInternal(compiledInternals, pipeline);
  if (compiled === undefined) throw new Error('run() expects a CompiledPipeline created by compile');

  const req = request as Record<string, unknown>;
  if (caller.assertions) assertExactSpec(req, compiled.pipeline.request, `pipeline "${compiled.pipeline.name}" request`);
  const entry = resolvePipelineEntry(compiled.pipeline, 0, req, false);
  const discovered = prepareOutbound(caller, entry.req);

  const runContext: RunContext = { compiled, services };
  return launchChildCall(
    caller,
    'run',
    null,
    null,
    childCancelNode => executeStage(
      entry.pipeline,
      entry.stageIndex,
      entry.req,
      discovered,
      caller,
      childCancelNode,
      runContext,
    ),
    compiled.pipeline.response,
    options?.signal,
  ) as Promise<Res>;
};

const closeHostState = (rootState: ScopeState): void => {
  if (rootState.closed) return;
  rootState.closed = true;

  let leakError: Error | null = null;
  const remaining = activeCallCount(rootState);
  if (remaining > 0) {
    leakError = new Error(`Host closed with ${remaining} uncancelled run(s)`);
  } else if (hasUnfulfilledResource(rootState)) {
    leakError = new Error('Host closed with unfulfilled resource custody');
  }

  // Cancel active calls before discarding owned resources so leaf I/O observes
  // `signal.aborted === true` synchronously before any resource `dispose()` runs.
  for (const [promise, record] of takeActiveCallEntries(rootState)) cancelCallRecord(rootState, promise, record);
  if (rootState.ownedResources !== null && rootState.ownedResources.size > 0) {
    discardResources(rootState, [...rootState.ownedResources]);
  }
  detachRootCancelNode(rootState.cancelNode);
  if (leakError !== null) throw leakError;
};

// Stage, stream, and detached-worker panic domains are independent and
// propagate strictly along explicit dependency edges (`await call`,
// `await reader.next()`). Severed background panics submit to `waitUntil`
// and invoke `onBackgroundError`, keeping client delivery lifetime decoupled
// from background cleanup and persistence while avoiding double-logging on
// `waitUntil`.
export const createHostScope = (options: CoreHostScopeOptions): HostScope => {
  const pendingBackground = new Set<Promise<unknown>>();
  const submitBackground: BackgroundSubmitter = (promise, source) => {
    const tracked = promise.then(undefined, error => {
      options.onBackgroundError?.(error, source);
    });
    const entry = tracked.finally(() => {
      pendingBackground.delete(entry);
    });
    entry.then(undefined, () => {});
    pendingBackground.add(entry);
    try {
      options.waitUntil(tracked);
    } catch (error) {
      pendingBackground.delete(entry);
      throw error;
    }
  };
  const drainBackground = async (): Promise<void> => {
    while (pendingBackground.size > 0) {
      await Promise.allSettled([...pendingBackground]);
    }
  };
  const rootCancelNode = createRootCancelNode(options.signal);
  const rootState = createScopeState(options.assertions, rootCancelNode, submitBackground, options.onLog);
  const hostScope: HostScope = {
    get signal(): AbortSignal {
      return getCancelNodeSignal(rootState.cancelNode);
    },
    ...makeScopeOperations(rootState),
    close: () => closeHostState(rootState),
    drainBackground,
  };
  scopeResourceBindings.set(hostScope, { state: rootState, buildChildScope: createPlainScope });
  return hostScope;
};

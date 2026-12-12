import { assertExactSpec, assertHandoff } from './assertions.ts';
import {
  activeCallCount,
  assertScopeOpen,
  cancelCallRecord,
  checkChildNormalExit,
  cleanupScopeAbnormalExit,
  createRootCancelNode,
  createScopeState,
  detachRootCancelNode,
  discardResources,
  getActiveCall,
  getCancelNodeSignal,
  hasUnfulfilledResource,
  launchChildCall,
  prepareOutbound,
  releaseContinuation,
  retainCancelNode,
  settleOwnedResourcesOnExit,
  takeActiveCallEntries,
  transferCallOwnership,
} from './custody.ts';
import type { BackgroundSubmitter, CallRecord, CancelNode, ScopeState, StageResult } from './custody.ts';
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
import type { ChildScopeLifecycle, Resource, ResourceInit, ResourceInternal } from '../resource.ts';
import type { CoreHostScopeOptions, HostScope, Scope } from '../scope.ts';
import type { CompiledPipeline, NormalizedSpec } from '../spec.ts';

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

const scopeResourceCreators = new WeakMap<
  object,
  <T>(init: ResourceInit<T, any>) => Resource<T>
>();

type ResourceChildScopeOf<TScope extends Scope> =
  TScope extends { readonly close: () => void } ? Scope : TScope;

// Package-internal Layer 1 -> Layer 2 SPI for constructing `Resource<T>`
// handles (such as `Stream<T, E>`). Kept out of `@floway-dev/pipeline`'s public
// export surface so business stages construct streams exclusively through the
// vetted `stream.ts` constructors rather than ad-hoc resources.
export const createScopedResource = <T, TScope extends Scope>(
  scope: TScope,
  init: ResourceInit<T, ResourceChildScopeOf<TScope>>,
): Resource<T> => {
  const create = scopeResourceCreators.get(scope);
  if (create === undefined) throw new Error('Invalid Scope passed to createScopedResource');
  return create(init);
};

const makeCreateResource = <TChildScope>(
  state: ScopeState,
  createChildScope: () => { scope: TChildScope; state: ScopeState; lifecycle: ChildScopeLifecycle },
) => <T>(init: ResourceInit<T, TChildScope>): Resource<T> => {
  assertScopeOpen(state, 'createResource');
  const toMoveResources: ResourceInternal[] = [];
  const seenResources = new Set<ResourceInternal>();
  if (init.moveResources !== undefined && init.moveResources.length > 0) {
    for (const item of init.moveResources) {
      const internal = getResourceInternal(item);
      if (internal === undefined) throw new Error('Invalid Resource passed to createResource moveResources');
      if (internal.owner !== state || internal.state !== 'unopened' || seenResources.has(internal)) {
        throw new Error('Cannot move Resource: holder does not own unopened custody');
      }
      seenResources.add(internal);
      toMoveResources.push(internal);
    }
  }
  const toMoveCalls: Array<{ readonly call: Promise<unknown>; readonly record: CallRecord }> = [];
  if (init.moveCalls !== undefined && init.moveCalls.length > 0) {
    const seenCalls = new Set<Promise<unknown>>();
    for (const call of init.moveCalls) {
      if (seenCalls.has(call)) {
        throw new Error('Cannot move call: duplicate call passed to createResource moveCalls');
      }
      const record = getActiveCall(state, call);
      if (record === undefined) {
        throw new Error('Invalid or already-cancelled call passed to createResource moveCalls');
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
      toMoveCalls.push({ call, record });
    }
  }
  const { scope, state: childState, lifecycle } = createChildScope();
  for (const internal of toMoveResources) transferResourceOwnership(state, childState, internal);
  for (const { call, record } of toMoveCalls) transferCallOwnership(state, childState, call, record);
  return createResource(state, init.setup, scope, lifecycle);
};

const makeScopeMethods = (state: ScopeState): Scope => {
  const createPlainChildScope = (): { scope: Scope; state: ScopeState; lifecycle: ChildScopeLifecycle } => {
    retainCancelNode(state.cancelNode);
    const childState = createScopeState(state.assertions, state.cancelNode, state.submitBackground, state.onLog, true);
    return {
      scope: makeScopeMethods(childState),
      state: childState,
      lifecycle: {
        checkNormalExit: () => checkChildNormalExit(childState),
        cleanupAbnormalExit: () => cleanupScopeAbnormalExit(childState),
      },
    };
  };

  const scopeObj: Scope = {
    get signal(): AbortSignal {
      return getCancelNodeSignal(state.cancelNode);
    },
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
    run: (pipeline, request, services) => {
      assertScopeOpen(state, 'run');
      return startCompiledRun(state, pipeline, request, services);
    },
  };
  scopeResourceCreators.set(scopeObj, makeCreateResource(state, createPlainChildScope));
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

  const createChildScope = (): { scope: Record<string, unknown>; state: ScopeState; lifecycle: ChildScopeLifecycle } => {
    retainCancelNode(state.cancelNode);
    const childState = createScopeState(state.assertions, state.cancelNode, state.submitBackground, state.onLog, true);
    return {
      scope: buildStageScope(childState, runContext, stageName, continuation),
      state: childState,
      lifecycle: {
        checkNormalExit: () => checkChildNormalExit(childState),
        cleanupAbnormalExit: () => cleanupScopeAbnormalExit(childState),
      },
    };
  };

  const scopeObj: Record<string, unknown> = {
    get signal(): AbortSignal {
      return getCancelNodeSignal(state.cancelNode);
    },
    open: <T>(resource: Resource<T>): T => {
      assertScopeOpen(state, 'open');
      return openResource(state, resource);
    },
    discard: (resource: Resource<unknown>): void => {
      assertScopeOpen(state, 'discard');
      const internal = getResourceInternal(resource);
      if (internal === undefined) {
        throw new Error('Invalid Resource passed to discard');
      }
      discardResource(state, internal, true);
    },
    cancel: (call: Promise<unknown>): void => {
      assertScopeOpen(state, 'cancel');
      const record = getActiveCall(state, call);
      if (record === undefined) {
        throw new Error('Invalid or already-cancelled call passed to cancel');
      }
      cancelCallRecord(state, call, record);
    },
    run: <Req, Res, S>(pipeline: CompiledPipeline<Req, Res, S>, request: Req, services: S): Promise<Res> => {
      assertScopeOpen(state, 'run');
      return startCompiledRun(state, pipeline, request, services);
    },
    services: runContext.services,
    get log(): Logger {
      return getStageLog();
    },
    detach: (worker: (services: unknown, log: Logger) => void | Promise<void>): void => {
      assertScopeOpen(state, 'detach');
      let armed = false;
      const work = Promise.resolve().then(() => (armed ? worker(runContext.services, getStageLog()) : undefined));
      state.submitBackground(work, 'detached-worker');
      armed = true;
    },
  };
  scopeResourceCreators.set(scopeObj, makeCreateResource(state, createChildScope));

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
    ) => (nextReq: Record<string, unknown>): Promise<Record<string, unknown>> => {
      assertScopeOpen(state, label);
      if (state.assertions) {
        assertHandoff(nextReq, continuation.checkedRequest!, reqProvides, reqConsumes, `stage "${continuation.stage.name}" ${label}()`);
      }
      const entry = resolvePipelineEntry(targetPipeline, targetStageIndex, nextReq, callKind === 'branch');
      const discovered = prepareOutbound(state, entry.req);
      return launchChildCall(state, callKind, resProvides, resConsumes, childCancelNode => executeStage(
        entry.pipeline,
        entry.stageIndex,
        entry.req,
        discovered,
        state,
        childCancelNode,
        runContext,
      ));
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
      const toObj: Record<string, (req: Record<string, unknown>) => Promise<Record<string, unknown>>> = {};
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
    // request payloads immediately in production mode; streaming stages must
    // complete this contract by capturing only the scalar fields needed inside
    // `createStream`, `transformStream`, and post-stream closures.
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
  const methods = makeScopeMethods(rootState);
  const hostScope: HostScope = {
    get signal(): AbortSignal {
      return getCancelNodeSignal(rootState.cancelNode);
    },
    open: methods.open,
    discard: methods.discard,
    cancel: methods.cancel,
    run: methods.run,
    close: () => closeHostState(rootState),
    drainBackground,
  };
  scopeResourceCreators.set(hostScope, scopeResourceCreators.get(methods)!);
  return hostScope;
};

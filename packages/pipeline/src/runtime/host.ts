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
import { createStageLogger, defaultLogSink, redactLogSink } from '../log.ts';
import type { Logger } from '../log.ts';
import {
  createResource,
  discardResource,
  getResourceInternal,
  openResource,
  transferResourceOwnership,
} from '../resource.ts';
import type { ChildScopeLifecycle, Resource, ResourceInit, ResourceInternal } from '../resource.ts';
import type { BackgroundErrorSource, HostScope, HostScopeOptions, Scope } from '../scope.ts';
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

const makeCreateResource = <TChildScope>(
  state: ScopeState,
  createChildScope: () => { scope: TChildScope; state: ScopeState; lifecycle: ChildScopeLifecycle },
) => <T>(init: ResourceInit<T, TChildScope>): Resource<T> => {
  assertScopeOpen(state, 'createResource');
  const toMove: ResourceInternal[] = [];
  if (init.move !== undefined && init.move.length > 0) {
    const seen = new Set<ResourceInternal>();
    for (const item of init.move) {
      const internal = getResourceInternal(item);
      if (internal === undefined) throw new Error('Invalid Resource passed to createResource move');
      if (internal.owner !== state || internal.state !== 'unopened' || seen.has(internal)) {
        throw new Error('Cannot move Resource: holder does not own unopened custody');
      }
      seen.add(internal);
      toMove.push(internal);
    }
  }
  const { scope, state: childState, lifecycle } = createChildScope();
  for (const internal of toMove) transferResourceOwnership(state, childState, internal);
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

  return {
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
    createResource: makeCreateResource(state, createPlainChildScope),
  };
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
    createResource: makeCreateResource(state, createChildScope),
  };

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

const isVitestEnv = (): boolean => (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.VITEST === 'true';

const BACKGROUND_ERROR_LABELS: Readonly<Record<BackgroundErrorSource, string>> = {
  'cancelled-call': 'cancelled pending call',
  'resource-dispose': 'resource background cleanup',
  'detached-worker': 'detached worker',
};

// Stage, stream, and detached-worker panic domains are independent and
// propagate strictly along explicit dependency edges (`await call`,
// `await reader.next()`). Severed background panics submit to `waitUntil`
// and invoke `onBackgroundError` (defaulting to redacted error logging),
// keeping client delivery lifetime decoupled from background cleanup and
// persistence while avoiding double-logging on `waitUntil`.
// Internal helper allowing `production-mode_test.ts` to test `assertions: false` under Vitest.
export const createHostScopeWithAssertions = (options: HostScopeOptions, assertions: boolean): HostScope => {
  const sink = redactLogSink(options.onLog ?? defaultLogSink);
  const onBackgroundError = options.onBackgroundError ?? ((error, source) => {
    sink({
      level: 'error',
      stage: 'pipeline:host',
      message: `Background ${BACKGROUND_ERROR_LABELS[source]} failed`,
      error,
    });
  });
  const pendingBackground = new Set<Promise<unknown>>();
  const submitBackground: BackgroundSubmitter = (promise, source) => {
    const tracked = promise.then(undefined, error => {
      onBackgroundError(error, source);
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
  const rootState = createScopeState(assertions, rootCancelNode, submitBackground, sink);
  const methods = makeScopeMethods(rootState);
  return {
    get signal(): AbortSignal {
      return getCancelNodeSignal(rootState.cancelNode);
    },
    open: methods.open,
    discard: methods.discard,
    cancel: methods.cancel,
    run: methods.run,
    createResource: methods.createResource,
    close: () => closeHostState(rootState),
    drainBackground,
  };
};

// Enables assertions automatically under Vitest so tests fail fast on custody
// and immutability violations while production runs execute at full speed.
export const createHostScope = (options: HostScopeOptions): HostScope =>
  createHostScopeWithAssertions(options, isVitestEnv());

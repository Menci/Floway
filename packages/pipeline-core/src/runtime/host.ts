import { assertExactSpec, assertHandoff } from './assertions.ts';
import { launchChildCall } from './call.ts';
import type { StageResult } from './call.ts';
import {
  assertScopeOpen,
  cancelCallRecord,
  checkChildNormalExit,
  cleanupScopeAbnormalExit,
  createScopeState,
  discardResources,
  prepareOutbound,
} from './custody.ts';
import type { CallRecord, ScopeState } from './custody.ts';
import { compiledInternals, edgeForTarget } from '../graph/ir.ts';
import type {
  BoundBranchInternal,
  CompiledPipelineInternal,
  NormalizedBranchEdge,
  PipelineInternal,
  StepInternal,
} from '../graph/ir.ts';
import type { BackgroundSink } from '../lifecycle.ts';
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
import type { HostScope, HostScopeOptions, Scope } from '../scope.ts';
import type { CompiledPipeline, NormalizedSpec } from '../spec.ts';

interface ContinuationContext {
  readonly pipeline: PipelineInternal;
  readonly stageIndex: number;
  readonly stage: StepInternal | BoundBranchInternal;
  readonly stageName: string;
  readonly testInput: Record<string, unknown> | null;
}

interface RunContext {
  readonly compiled: CompiledPipelineInternal;
  readonly services: unknown;
}

const makeScopeMethods = (state: ScopeState): Scope => ({
  signal: state.signal,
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
    const record = state.activeCalls.get(call);
    if (record === undefined) {
      throw new Error('Invalid or already-cancelled call passed to cancel');
    }
    cancelCallRecord(state, call, record);
  },
  run: (pipeline, request, services) => {
    assertScopeOpen(state, 'run');
    return startCompiledRun(state, pipeline, request, services);
  },
});

const buildStageScope = (
  state: ScopeState,
  runContext: RunContext,
  stageLog: Logger,
  continuation: ContinuationContext | null,
): Record<string, unknown> => {
  const createChildScope = (): { scope: Record<string, unknown>; state: ScopeState; lifecycle: ChildScopeLifecycle } => {
    const childState = createScopeState(state.assertions, state.signal, state.background, state.onLog);
    return {
      scope: buildStageScope(childState, runContext, stageLog, continuation),
      state: childState,
      lifecycle: {
        checkNormalExit: () => checkChildNormalExit(childState),
        cleanupAbnormalExit: () => cleanupScopeAbnormalExit(childState),
      },
    };
  };

  const scopeObj: Record<string, unknown> = {
    ...makeScopeMethods(state),
    services: runContext.services,
    log: stageLog,
    detach: (worker: (services: unknown, log: Logger) => void | Promise<void>): void => {
      assertScopeOpen(state, 'detach');
      let armed = false;
      const work = Promise.resolve().then(() => (armed ? worker(runContext.services, stageLog) : undefined));
      state.background.submitBackground(work, 'detached-worker');
      armed = true;
    },
    createResource: <T>(init: ResourceInit<T>): Resource<T> => {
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
    },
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
        assertHandoff(nextReq, continuation.testInput!, reqProvides, reqConsumes, `stage "${continuation.stageName}" ${label}()`);
      }
      let outboundReq = nextReq;
      if (callKind === 'branch') {
        // Shallow-project onto the target pipeline's declared request keys so
        // outer keys cannot leak across a branch boundary.
        const projected: Record<string, unknown> = {};
        for (const key of targetPipeline.request.keys()) {
          if (Object.hasOwn(nextReq, key)) projected[key] = nextReq[key];
        }
        outboundReq = projected;
      }
      const discovered = prepareOutbound(state, outboundReq);
      return launchChildCall(state, callKind, resProvides, resConsumes, childSignal => executeStage(
        targetPipeline,
        targetStageIndex,
        outboundReq,
        discovered,
        state,
        childSignal,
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
      const { branch } = continuation.stage;
      const targetMap = runContext.compiled.resolvedTargets.get(continuation.pipeline)!;
      const toObj: Record<string, (req: Record<string, unknown>) => Promise<Record<string, unknown>>> = {};
      for (const [targetKey, targetPipeline] of targetMap) {
        const edge: NormalizedBranchEdge = edgeForTarget(branch.branchEdges, targetKey);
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
  signal: AbortSignal,
  runContext: RunContext,
): Promise<StageResult> => {
  const stage = stageIndex < pipeline.steps.length ? pipeline.steps[stageIndex]! : pipeline.tail;
  const stageName = stage.kind === 'branch' ? stage.branch.name : stage.name;
  const executeFn = stage.kind === 'branch' ? stage.branch.execute : stage.execute;
  const stageState = createScopeState(fromOwner.assertions, signal, fromOwner.background, fromOwner.onLog);
  const stageLog = createStageLogger(stageName, fromOwner.onLog);

  const continuation: ContinuationContext | null = stage.kind === 'terminal'
    ? null
    : { pipeline, stageIndex, stage, stageName, testInput: fromOwner.assertions ? req : null };
  const stageScope = buildStageScope(stageState, runContext, stageLog, continuation);

  try {
    for (const resource of incomingResources) transferResourceOwnership(fromOwner, stageState, resource);

    const execution = executeFn(req, stageScope);
    // Drop the parameter binding before suspending so this async frame does
    // not pin request payloads across downstream awaits in production mode.
    req = undefined as never;
    const res = await execution;
    stageState.closed = true;

    let contPromise: Promise<unknown> | null = null;
    let cont: CallRecord | null = null;
    for (const [promise, record] of stageState.activeCalls) {
      if (record.kind === 'run') throw new Error(`Stage "${stageName}" exited with an uncancelled scope.run() call`);
      if (record.state !== 'fulfilled') {
        throw new Error(`Stage "${stageName}" exited with an uncancelled ${record.state} child call`);
      }
      if (cont !== null) {
        throw new Error(`Stage "${stageName}" exited with ${stageState.activeCalls.size} uncancelled fulfilled continuations`);
      }
      contPromise = promise;
      cont = record;
    }

    if (cont === null) {
      if (stage.kind === 'terminal') {
        if (stageState.assertions) assertExactSpec(res, stage.responseSpec, `terminal "${stageName}" response`);
      } else {
        const shortCircuitSpec = stage.kind === 'step' ? stage.shortCircuitSpec : stage.branch.shortCircuitSpec;
        if (shortCircuitSpec === null) {
          throw new Error(`Stage "${stageName}" returned without a shortCircuit declaration`);
        }
        if (stageState.assertions) assertExactSpec(res, shortCircuitSpec, `stage "${stageName}" shortCircuit`);
      }
    } else if (stageState.assertions) {
      assertHandoff(res, cont.testAnswer!, cont.resProvides!, cont.resConsumes!, `stage "${stageName}" handoff`);
    }

    const discovered = prepareOutbound(stageState, res);
    for (const resource of [...stageState.ownedResources]) {
      if (discovered.has(resource)) continue;
      if (resource.state === 'unopened' || resource.state === 'opened') {
        throw new Error(`Stage "${stageName}" exited with unfulfilled resource custody`);
      }
      if (resource.state === 'settled') discardResource(stageState, resource, false);
    }

    // Remove the handed-off continuation only after outbound validation passes
    // so abnormal exit still cleans it up on throw.
    if (cont !== null) {
      stageState.activeCalls.delete(contPromise!);
      cont.testAnswer = null;
    }

    return { response: res, resourcesToTransfer: discovered, fromOwner: stageState };
  } catch (error) {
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
  const compiled = typeof pipeline === 'object' && pipeline !== null ? compiledInternals.get(pipeline) : undefined;
  if (compiled === undefined) throw new Error('run() expects a CompiledPipeline created by compile');

  const req = request as Record<string, unknown>;
  if (caller.assertions) assertExactSpec(req, compiled.pipeline.request, `pipeline "${compiled.pipeline.name}" request`);
  const discovered = prepareOutbound(caller, req);

  const runContext: RunContext = { compiled, services };
  return launchChildCall(
    caller,
    'run',
    null,
    null,
    childSignal => executeStage(
      compiled.pipeline,
      0,
      req,
      discovered,
      caller,
      childSignal,
      runContext,
    ),
    compiled.pipeline.response,
  ) as Promise<Res>;
};

const closeHostState = (rootState: ScopeState): void => {
  if (rootState.closed) return;
  rootState.closed = true;

  let leakError: Error | null = null;
  if (rootState.activeCalls.size > 0) {
    leakError = new Error(`Host closed with ${rootState.activeCalls.size} uncancelled run(s)`);
  } else {
    for (const resource of rootState.ownedResources) {
      if (resource.state === 'unopened' || resource.state === 'opened') {
        leakError = new Error('Host closed with unfulfilled resource custody');
        break;
      }
    }
  }

  discardResources(rootState, [...rootState.ownedResources]);
  for (const [promise, record] of [...rootState.activeCalls.entries()]) cancelCallRecord(rootState, promise, record);
  if (leakError !== null) throw leakError;
};

export const createHostScope = (options: HostScopeOptions): HostScope => {
  const assertions = options.assertions === true;
  const background: BackgroundSink = {
    submitBackground: (promise, source) => {
      const tracked = promise.catch(error => {
        options.onBackgroundError?.(error, source);
        throw error;
      });
      tracked.then(undefined, () => {});
      options.waitUntil(tracked);
    },
  };
  const rootState = createScopeState(assertions, options.signal, background, options.onLog);
  return {
    ...makeScopeMethods(rootState),
    close: () => closeHostState(rootState),
  };
};

import { assertExactSpec, assertHandoff } from './assertions.ts';
import { launchChildCall } from './call.ts';
import type { StageResult } from './call.ts';
import {
  assertScopeOpen,
  checkChildNormalExit,
  cleanupScopeAbnormalExit,
  createScopeState,
  discardCallRecord,
  discardResources,
  prepareOutbound,
} from './custody.ts';
import type { CallRecord, ScopeState } from './custody.ts';
import { createFuture } from '../future.ts';
import type { Future, FutureSink } from '../future.ts';
import { compiledInternals, edgeForTarget } from '../graph/ir.ts';
import type {
  CompiledPipelineInternal,
  NormalizedIntoEdge,
  PipelineInternal,
  StageInternal,
} from '../graph/ir.ts';
import type { BackgroundSink } from '../lifecycle.ts';
import {
  createResource,
  discardResource,
  getResourceInternal,
  isResource,
  openResource,
  transferResourceOwnership,
} from '../resource.ts';
import type { ChildScopeLifecycle, Resource, ResourceInit, ResourceInternal } from '../resource.ts';
import type { HostScope, HostScopeOptions, RunOptions, Scope } from '../scope.ts';
import type { CompiledPipeline, NormalizedSpec } from '../spec.ts';

interface ContinuationContext {
  readonly pipeline: PipelineInternal;
  readonly stageIndex: number;
  readonly stage: StageInternal;
  readonly testInput: Record<string, unknown> | null;
}

interface RunContext {
  readonly compiled: CompiledPipelineInternal;
  readonly services: unknown;
  readonly deriveServices: ((services: unknown, stageName: string) => unknown) | undefined;
}

const abortCall = (state: ScopeState, call: Promise<unknown>, reason?: unknown): void => {
  const controller = state.callControllers.get(call);
  if (controller === undefined) throw new Error('Invalid call key passed to abort');
  if (reason !== undefined) controller.abort(reason);
  else controller.abort();
};

const discardCall = (state: ScopeState, call: Promise<unknown>): void => {
  const record = state.activeCalls.get(call);
  if (record === undefined) throw new Error('Invalid or already-discarded call passed to discard');
  discardCallRecord(state, call, record);
};

const makeScopeMethods = (state: ScopeState): Scope => ({
  signal: state.signal,
  open: <T>(resource: Resource<T>): T => {
    assertScopeOpen(state, 'open');
    return openResource(state, resource);
  },
  discard: target => {
    assertScopeOpen(state, 'discard');
    if (isResource(target)) {
      const internal = getResourceInternal(target);
      if (internal === undefined) throw new Error('Invalid Resource passed to discard');
      discardResource(state, internal, true);
      return;
    }
    if (target instanceof Promise) {
      discardCall(state, target);
      return;
    }
    throw new Error('Invalid target passed to discard: expected an active child call Promise or a Resource');
  },
  abort: (call, reason) => {
    assertScopeOpen(state, 'abort');
    abortCall(state, call, reason);
  },
  cancel: (call, reason) => {
    assertScopeOpen(state, 'cancel');
    abortCall(state, call, reason);
    discardCall(state, call);
  },
  run: (pipeline, input, runOptions) => {
    assertScopeOpen(state, 'run');
    return startCompiledRun(state, pipeline, input, runOptions);
  },
});

const buildStageScope = (
  state: ScopeState,
  runContext: RunContext,
  stageServices: unknown,
  continuation: ContinuationContext | null,
): Record<string, unknown> => {
  const createChildScope = (): { scope: Record<string, unknown>; state: ScopeState; lifecycle: ChildScopeLifecycle } => {
    const childState = createScopeState(state.assertions, state.signal, state.background, state.futureSink);
    return {
      scope: buildStageScope(childState, runContext, stageServices, continuation),
      state: childState,
      lifecycle: {
        checkNormalExit: () => checkChildNormalExit(childState),
        cleanupAbnormalExit: () => cleanupScopeAbnormalExit(childState),
      },
    };
  };

  const scopeObj: Record<string, unknown> = {
    ...makeScopeMethods(state),
    services: stageServices,
    detach: (worker: (services: unknown) => void | Promise<void>): void => {
      assertScopeOpen(state, 'detach');
      let armed = false;
      const work = Promise.resolve().then(() => (armed ? worker(stageServices) : undefined));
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
    createFuture: <T>(source: Promise<T> | (() => T | Promise<T>)): Future<T> => {
      assertScopeOpen(state, 'createFuture');
      return createFuture(state, source);
    },
  };

  if (continuation !== null) {
    const bindCall = (
      callKind: 'through' | 'into',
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
        assertHandoff(nextReq, continuation.testInput!, reqProvides, reqConsumes, `stage "${continuation.stage.name}" ${label}()`);
      }
      const discovered = prepareOutbound(state, nextReq);
      return launchChildCall(state, callKind, resProvides, resConsumes, (childSignal, childSink) => executeStage(
        targetPipeline,
        targetStageIndex,
        nextReq,
        discovered,
        state,
        childSignal,
        runContext,
        childSink,
      ));
    };

    const { detail } = continuation.stage;
    if (detail.kind === 'through') {
      scopeObj.next = bindCall(
        'through',
        'next',
        detail.request.provides,
        detail.request.consumes,
        detail.response.provides,
        detail.response.consumes,
        continuation.pipeline,
        continuation.stageIndex + 1,
      );
    } else if (detail.kind === 'into-named' || detail.kind === 'into-dynamic') {
      const targetMap = runContext.compiled.resolvedTargets.get(continuation.pipeline)!;
      const intoObj: Record<string, (req: Record<string, unknown>) => Promise<Record<string, unknown>>> = {};
      for (const [targetKey, targetPipeline] of targetMap) {
        const edge: NormalizedIntoEdge = edgeForTarget(detail, targetKey);
        intoObj[targetKey] = bindCall(
          'into',
          `into.${targetKey}`,
          edge.request.provides,
          edge.request.consumes,
          edge.response.provides,
          edge.response.consumes,
          targetPipeline,
          0,
        );
      }
      scopeObj.into = Object.freeze(intoObj);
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
  futureSink: FutureSink,
): Promise<StageResult> => {
  const stage = stageIndex < pipeline.stages.length ? pipeline.stages[stageIndex]! : pipeline.tail;
  const stageState = createScopeState(fromOwner.assertions, signal, fromOwner.background, futureSink);
  const stageServices = runContext.deriveServices === undefined
    ? runContext.services
    : runContext.deriveServices(runContext.services, stage.name);

  const continuation: ContinuationContext | null = stage.detail.kind === 'return'
    ? null
    : { pipeline, stageIndex, stage, testInput: fromOwner.assertions ? req : null };
  const stageScope = buildStageScope(stageState, runContext, stageServices, continuation);

  try {
    for (const resource of incomingResources) transferResourceOwnership(fromOwner, stageState, resource);

    const execution = stage.execute(req, stageScope);
    // Drop the parameter binding before suspending so this async frame does
    // not pin request payloads across downstream awaits in production mode.
    req = undefined as never;
    const res = await execution;
    stageState.closed = true;

    let contPromise: Promise<unknown> | null = null;
    let cont: CallRecord | null = null;
    for (const [promise, record] of stageState.activeCalls) {
      if (record.kind === 'run') throw new Error(`Stage "${stage.name}" exited with an undiscarded scope.run() call`);
      if (record.state !== 'fulfilled') {
        throw new Error(`Stage "${stage.name}" exited with an undiscarded ${record.state} child call`);
      }
      if (cont !== null) {
        throw new Error(`Stage "${stage.name}" exited with ${stageState.activeCalls.size} undiscarded fulfilled continuations`);
      }
      contPromise = promise;
      cont = record;
    }

    if (cont === null) {
      if (stage.returnSpec === null) throw new Error(`Stage "${stage.name}" returned in-place without a returns declaration`);
      if (stageState.assertions) assertExactSpec(res, stage.returnSpec, `stage "${stage.name}" return`);
    } else if (stageState.assertions) {
      assertHandoff(res, cont.testAnswer!, cont.resProvides!, cont.resConsumes!, `stage "${stage.name}" handoff`);
    }

    const discovered = prepareOutbound(stageState, res);
    for (const resource of [...stageState.ownedResources]) {
      if (discovered.has(resource)) continue;
      if (resource.state === 'unopened' || resource.state === 'opened') {
        throw new Error(`Stage "${stage.name}" exited with unfulfilled resource custody`);
      }
      if (resource.state === 'settled') discardResource(stageState, resource, false);
    }

    // Transfer handed-off continuation futures and remove the call only after
    // outbound validation passes so abnormal exit still cleans it up on throw.
    if (cont !== null) {
      cont.futureSink.transferTo(futureSink);
      stageState.activeCalls.delete(contPromise!);
      cont.testAnswer = null;
    }
    stageState.createdFutures.clear();

    return { response: res, resourcesToTransfer: discovered, fromOwner: stageState };
  } catch (error) {
    cleanupScopeAbnormalExit(stageState);
    throw error;
  }
};

const startCompiledRun = <I, O, S>(
  caller: ScopeState,
  pipeline: CompiledPipeline<I, O, S>,
  input: I,
  runOptions: RunOptions<S>,
): Promise<O> => {
  const compiled = typeof pipeline === 'object' && pipeline !== null ? compiledInternals.get(pipeline) : undefined;
  if (compiled === undefined) throw new Error('run() expects a CompiledPipeline created by compile');

  const req = input as Record<string, unknown>;
  if (caller.assertions) assertExactSpec(req, compiled.pipeline.entry, `pipeline "${compiled.pipeline.name}" entry`);
  const discovered = prepareOutbound(caller, req);

  const runContext: RunContext = {
    compiled,
    services: runOptions.services,
    deriveServices: runOptions.deriveServices as ((services: unknown, stageName: string) => unknown) | undefined,
  };
  return launchChildCall(
    caller,
    'run',
    null,
    null,
    (childSignal, childSink) => executeStage(
      compiled.pipeline,
      0,
      req,
      discovered,
      caller,
      childSignal,
      runContext,
      childSink,
    ),
    compiled.pipeline.exit,
  ) as Promise<O>;
};

const closeHostState = (rootState: ScopeState): void => {
  if (rootState.closed) return;
  rootState.closed = true;

  let leakError: Error | null = null;
  if (rootState.activeCalls.size > 0) {
    leakError = new Error(`Host closed with ${rootState.activeCalls.size} undiscarded run(s)`);
  } else {
    for (const resource of rootState.ownedResources) {
      if (resource.state === 'unopened' || resource.state === 'opened') {
        leakError = new Error('Host closed with unfulfilled resource custody');
        break;
      }
    }
  }

  discardResources(rootState, [...rootState.ownedResources]);
  for (const [promise, record] of [...rootState.activeCalls.entries()]) discardCallRecord(rootState, promise, record);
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
  const rootState = createScopeState(assertions, options.signal, background, null);
  return {
    ...makeScopeMethods(rootState),
    close: () => closeHostState(rootState),
  };
};

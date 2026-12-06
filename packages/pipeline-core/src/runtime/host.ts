import { assertExactSpec, assertHandoff } from './assertions.ts';
import { launchChildCall } from './call.ts';
import type { StageResult } from './call.ts';
import {
  assertScopeOpen,
  checkProducerNormalExit,
  cleanupScopeAbnormalExit,
  createScopeState,
  discardCallRecord,
  discardStreams,
  mergeExtractors,
  prepareOutboundFacts,
} from './custody.ts';
import type { CallRecord, ScopeState } from './custody.ts';
import type { Result } from '../base/result.ts';
import { createFuture } from '../future.ts';
import type { Future, FutureSink } from '../future.ts';
import { compiledInternals, edgeForTarget, EMPTY_CONSUMES, EMPTY_SPEC } from '../graph/ir.ts';
import type {
  CompiledPipelineInternal,
  FactSpaceInternal,
  NormalizedIntoEdge,
  PipelineInternal,
  StageInternal,
} from '../graph/ir.ts';
import type { BackgroundSink, ProducerLifecycle } from '../lifecycle.ts';
import type { HostScope, HostScopeOptions, RunOptions, Scope } from '../scope.ts';
import type { CompiledPipeline, ExtractorMap, NormalizedSpec } from '../spec.ts';
import {
  createStream,
  discardStream,
  getStreamInternal,
  isStream,
  openStream,
  transferStreamOwnership,
} from '../stream.ts';
import type { Stream, StreamInternal, StreamReader } from '../stream.ts';

interface ContinuationContext {
  readonly pipeline: PipelineInternal;
  readonly stageIndex: number;
  readonly stage: StageInternal;
  readonly reqExtractors: ExtractorMap;
  readonly testInputFacts: Record<string, unknown> | null;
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
  openStream: <T, E>(stream: Stream<T, E>): StreamReader<T, E> => {
    assertScopeOpen(state, 'openStream');
    return openStream(state, stream);
  },
  discard: target => {
    assertScopeOpen(state, 'discard');
    if (isStream(target)) {
      const internal = getStreamInternal(target);
      if (internal === undefined) throw new Error('Invalid Stream passed to discard');
      discardStream(state, internal, true);
      return;
    }
    if (target instanceof Promise) {
      discardCall(state, target);
      return;
    }
    throw new Error('Invalid target passed to discard: expected an active child call Promise or a Stream');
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
  run: (pipeline, facts, runOptions) => {
    assertScopeOpen(state, 'run');
    return startCompiledRun(state, pipeline, facts, runOptions);
  },
});

const buildStageScope = (
  state: ScopeState,
  runContext: RunContext,
  stageServices: unknown,
  continuation: ContinuationContext | null,
): Record<string, unknown> => {
  const createChildProducer = (): { scope: Record<string, unknown>; state: ScopeState; lifecycle: ProducerLifecycle } => {
    const childState = createScopeState(state.assertions, state.signal, state.background, state.futureSink);
    return {
      scope: buildStageScope(childState, runContext, stageServices, continuation),
      state: childState,
      lifecycle: {
        checkNormalExit: () => checkProducerNormalExit(childState),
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
    createStream: <T, E>(factory: (scope: unknown) => AsyncIterable<Result<T, E>>): Stream<T, E> => {
      assertScopeOpen(state, 'createStream');
      const { scope, lifecycle } = createChildProducer();
      return createStream(state, factory, scope, lifecycle);
    },
    transformStream: <TIn, EIn, TOut, EOut>(
      source: Stream<TIn, EIn>,
      factory: (reader: StreamReader<TIn, EIn>, scope: unknown) => AsyncIterable<Result<TOut, EOut>>,
    ): Stream<TOut, EOut> => {
      assertScopeOpen(state, 'transformStream');
      const sourceInternal = getStreamInternal(source);
      if (sourceInternal === undefined) throw new Error('Invalid Stream passed to transformStream');
      if (sourceInternal.owner !== state || sourceInternal.state !== 'unopened') {
        throw new Error('Cannot transform Stream: holder does not own unopened custody');
      }
      const { scope, state: producerState, lifecycle } = createChildProducer();
      transferStreamOwnership(state, producerState, sourceInternal);
      const reader = openStream(producerState, source);
      return createStream(state, s => factory(reader, s), scope, lifecycle);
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
      writeSpace: FactSpaceInternal,
      targetPipeline: PipelineInternal,
      targetStageIndex: number,
    ) => (nextFacts: Record<string, unknown>): Promise<Record<string, unknown>> => {
      assertScopeOpen(state, label);
      if (state.assertions) {
        assertHandoff(nextFacts, continuation.testInputFacts!, reqProvides, reqConsumes, `stage "${continuation.stage.name}" ${label}()`);
      }
      const updated = mergeExtractors(continuation.reqExtractors, writeSpace.requestExtractors, reqConsumes, reqProvides);
      const childExtractors = callKind === 'into'
        ? mergeExtractors(updated, targetPipeline.space.requestExtractors, EMPTY_CONSUMES, EMPTY_SPEC, targetPipeline.entry)
        : updated;
      const discovered = prepareOutboundFacts(state, nextFacts, childExtractors);
      return launchChildCall(state, callKind, resProvides, resConsumes, (childSignal, childSink) => executeStage(
        targetPipeline,
        targetStageIndex,
        nextFacts,
        childExtractors,
        discovered.streams,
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
        continuation.pipeline.space,
        continuation.pipeline,
        continuation.stageIndex + 1,
      );
    } else if (detail.kind === 'into-named' || detail.kind === 'into-dynamic') {
      const targetMap = runContext.compiled.resolvedTargets.get(continuation.pipeline)!;
      const intoObj: Record<string, (facts: Record<string, unknown>) => Promise<Record<string, unknown>>> = {};
      for (const [targetKey, targetPipeline] of targetMap) {
        const edge: NormalizedIntoEdge = edgeForTarget(detail, targetKey);
        intoObj[targetKey] = bindCall(
          'into',
          `into.${targetKey}`,
          edge.request.provides,
          edge.request.consumes,
          edge.response.provides,
          edge.response.consumes,
          edge.targetSpace ?? targetPipeline.space,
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
  reqFacts: Record<string, unknown>,
  reqExtractors: ExtractorMap,
  incomingStreams: ReadonlySet<StreamInternal>,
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
    : { pipeline, stageIndex, stage, reqExtractors, testInputFacts: fromOwner.assertions ? reqFacts : null };
  const stageScope = buildStageScope(stageState, runContext, stageServices, continuation);

  try {
    for (const stream of incomingStreams) transferStreamOwnership(fromOwner, stageState, stream);

    const execution = stage.execute(reqFacts, stageScope);
    // Drop the parameter binding before suspending so this async frame does
    // not pin request payloads across downstream awaits in production mode.
    reqFacts = undefined as never;
    const outFacts = await execution;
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

    let outExtractors: ExtractorMap;
    if (cont === null) {
      if (stage.returnSpec === null) throw new Error(`Stage "${stage.name}" returned in-place without a returns declaration`);
      if (stageState.assertions) assertExactSpec(outFacts, stage.returnSpec, `stage "${stage.name}" return`);
      outExtractors = pipeline.space.responseExtractors;
    } else {
      if (stageState.assertions) assertHandoff(outFacts, cont.testAnswer!, cont.resProvides!, cont.resConsumes!, `stage "${stage.name}" handoff`);
      outExtractors = mergeExtractors(cont.answerExtractors!, pipeline.space.responseExtractors, cont.resConsumes!, cont.resProvides!);
    }

    const discovered = prepareOutboundFacts(stageState, outFacts, outExtractors);
    for (const stream of [...stageState.ownedStreams]) {
      if (discovered.streams.has(stream)) continue;
      if (stream.state === 'unopened' || stream.state === 'opened') {
        throw new Error(`Stage "${stage.name}" exited with unfulfilled stream custody`);
      }
      if (stream.state === 'err-delivered') discardStream(stageState, stream, false);
    }

    // Transfer handed-off continuation futures and remove the call only after
    // outbound validation passes so abnormal exit still cleans it up on throw.
    if (cont !== null) {
      cont.futureSink.transferTo(futureSink);
      stageState.activeCalls.delete(contPromise!);
      cont.testAnswer = null;
      cont.answerExtractors = null;
    }
    stageState.createdFutures.clear();

    return { facts: outFacts, extractors: outExtractors, streamsToTransfer: discovered.streams, fromOwner: stageState };
  } catch (error) {
    cleanupScopeAbnormalExit(stageState);
    throw error;
  }
};

const startCompiledRun = <I, O, S>(
  caller: ScopeState,
  pipeline: CompiledPipeline<I, O, S>,
  facts: I,
  runOptions: RunOptions<S>,
): Promise<O> => {
  const compiled = typeof pipeline === 'object' && pipeline !== null ? compiledInternals.get(pipeline) : undefined;
  if (compiled === undefined) throw new Error('run() expects a CompiledPipeline created by compile');

  const reqFacts = facts as Record<string, unknown>;
  const reqExtractors = compiled.pipeline.space.requestExtractors;
  if (caller.assertions) assertExactSpec(reqFacts, compiled.pipeline.entry, `pipeline "${compiled.pipeline.name}" entry`);
  const discovered = prepareOutboundFacts(caller, reqFacts, reqExtractors);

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
      reqFacts,
      reqExtractors,
      discovered.streams,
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
    for (const stream of rootState.ownedStreams) {
      if (stream.state === 'unopened' || stream.state === 'opened') {
        leakError = new Error('Host closed with unfulfilled stream custody');
        break;
      }
    }
  }

  discardStreams(rootState, [...rootState.ownedStreams]);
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

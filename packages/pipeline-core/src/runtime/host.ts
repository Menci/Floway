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
import { edgeForTarget, EMPTY_CONSUMES, EMPTY_SPEC, entryInternals } from '../graph/ir.ts';
import type {
  EntryInternal,
  FactSpaceInternal,
  NormalizedIntoEdge,
  PipelineInternal,
  StageInternal,
} from '../graph/ir.ts';
import { createManagedDeferred, isDeferred, readManagedDeferred } from '../handles/deferred.ts';
import type { Deferred, DeferredSink } from '../handles/deferred.ts';
import {
  createManagedStream,
  discardManagedStream,
  getStreamInternal,
  isManagedStream,
  openManagedStream,
  transferStreamOwnership,
} from '../handles/stream.ts';
import type { ManagedStream, StreamCursor, StreamInternal } from '../handles/stream.ts';
import type { BackgroundSink, ProducerLifecycle } from '../lifecycle.ts';
import type { HostScope, HostScopeOptions, RootHostScope, RunOptions, WorkerScope } from '../scope.ts';
import type { Entry, ExtractorMap, NormalizedSpec } from '../spec.ts';

interface ContinuationContext {
  readonly pipeline: PipelineInternal;
  readonly stageIndex: number;
  readonly stage: StageInternal;
  readonly reqExtractors: ExtractorMap;
  readonly testInputFacts: Record<string, unknown> | null;
}

interface RunContext {
  readonly entryInternal: EntryInternal;
  readonly services: unknown;
  readonly scopeServices: ((services: unknown, stageName: string) => unknown) | undefined;
}

const makeHostMethods = (state: ScopeState): HostScope => {
  function read<T>(deferred: Deferred<T>): Promise<T>;
  function read<T, E>(stream: ManagedStream<T, E>): StreamCursor<T, E>;
  function read(target: Deferred<unknown> | ManagedStream<unknown, unknown>): Promise<unknown> | StreamCursor<unknown, unknown> {
    assertScopeOpen(state, 'read');
    if (isDeferred(target)) return readManagedDeferred(target);
    if (isManagedStream(target)) return openManagedStream(state, target);
    throw new Error('Invalid target passed to read: expected a Deferred or ManagedStream');
  }

  const discardCall = (call: Promise<unknown>): void => {
    assertScopeOpen(state, 'discard');
    const record = state.activeCalls.get(call);
    if (record === undefined) throw new Error('Invalid or already-discarded call passed to discard');
    discardCallRecord(state, call, record);
  };

  return {
    signal: state.signal,
    read,
    discard: target => {
      assertScopeOpen(state, 'discard');
      if (isManagedStream(target)) {
        const internal = getStreamInternal(target);
        if (internal === undefined) throw new Error('Invalid ManagedStream passed to discard');
        discardManagedStream(state, internal, true);
        return;
      }
      if (target instanceof Promise) {
        discardCall(target);
        return;
      }
      throw new Error('Invalid target passed to discard: expected an active child call Promise or a ManagedStream');
    },
    abort: (call, reason) => {
      assertScopeOpen(state, 'abort');
      const controller = state.callControllers.get(call);
      if (controller === undefined) throw new Error('Invalid call key passed to abort');
      if (reason !== undefined) controller.abort(reason);
      else controller.abort();
      return { discard: () => discardCall(call) };
    },
    run: (entry, facts, runOptions) => {
      assertScopeOpen(state, 'run');
      return startEntryRun(state, entry, facts, runOptions);
    },
  };
};

const buildProducerScope = (
  state: ScopeState,
  runContext: RunContext,
  stageServices: unknown,
  continuation: ContinuationContext | null,
): Record<string, unknown> => {
  const createChildProducer = (): { scope: Record<string, unknown>; state: ScopeState; lifecycle: ProducerLifecycle } => {
    const childState = createScopeState(state.strict, state.signal, state.background, state.deferredSink);
    return {
      scope: buildProducerScope(childState, runContext, stageServices, continuation),
      state: childState,
      lifecycle: {
        checkNormalExit: () => checkProducerNormalExit(childState),
        cleanupAbnormalExit: () => cleanupScopeAbnormalExit(childState),
      },
    };
  };

  const scopeObj: Record<string, unknown> = {
    ...makeHostMethods(state),
    services: stageServices,
    detach: (worker: (scope: WorkerScope<unknown>) => void | Promise<void>): void => {
      assertScopeOpen(state, 'detach');
      const workerScope: WorkerScope<unknown> = Object.freeze({ services: stageServices });
      let armed = false;
      const work = Promise.resolve().then(() => (armed ? worker(workerScope) : undefined));
      state.background.submitBackground(work, 'detached-worker');
      armed = true;
    },
    createStream: <T, E>(factory: (scope: unknown) => AsyncIterable<Result<T, E>>): ManagedStream<T, E> => {
      assertScopeOpen(state, 'createStream');
      const { scope, lifecycle } = createChildProducer();
      return createManagedStream(state, factory, scope, lifecycle);
    },
    wrapStream: <TIn, EIn, TOut, EOut>(
      source: ManagedStream<TIn, EIn>,
      factory: (cursor: StreamCursor<TIn, EIn>, scope: unknown) => AsyncIterable<Result<TOut, EOut>>,
    ): ManagedStream<TOut, EOut> => {
      assertScopeOpen(state, 'wrapStream');
      const sourceInternal = getStreamInternal(source);
      if (sourceInternal === undefined) throw new Error('Invalid ManagedStream passed to wrapStream');
      if (sourceInternal.owner !== state || sourceInternal.state !== 'unopened') {
        throw new Error('Cannot wrap ManagedStream: holder does not own unopened custody');
      }
      const { scope, state: producerState, lifecycle } = createChildProducer();
      transferStreamOwnership(state, producerState, sourceInternal);
      const cursor = openManagedStream(producerState, source);
      return createManagedStream(state, s => factory(cursor, s), scope, lifecycle);
    },
    createDeferred: <T>(factory: (scope: unknown) => T | Promise<T>): Deferred<T> => {
      assertScopeOpen(state, 'createDeferred');
      const { scope, lifecycle } = createChildProducer();
      return createManagedDeferred(state, factory, scope, lifecycle);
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
      if (state.strict) {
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
      const targetMap = runContext.entryInternal.resolvedTargets.get(continuation.pipeline)!;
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
  deferredSink: DeferredSink,
): Promise<StageResult> => {
  const stage = stageIndex < pipeline.stages.length ? pipeline.stages[stageIndex]! : pipeline.ending;
  const stageState = createScopeState(fromOwner.strict, signal, fromOwner.background, deferredSink);
  const stageServices = runContext.scopeServices === undefined
    ? runContext.services
    : runContext.scopeServices(runContext.services, stage.name);

  const continuation: ContinuationContext | null = stage.detail.kind === 'terminal'
    ? null
    : { pipeline, stageIndex, stage, reqExtractors, testInputFacts: fromOwner.strict ? reqFacts : null };
  const stageScope = buildProducerScope(stageState, runContext, stageServices, continuation);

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
      if (stage.returnSpec === null) throw new Error(`Stage "${stage.name}" returned in-place without a return declaration`);
      if (stageState.strict) assertExactSpec(outFacts, stage.returnSpec, `stage "${stage.name}" return`);
      outExtractors = pipeline.space.responseExtractors;
    } else {
      if (stageState.strict) assertHandoff(outFacts, cont.testAnswer!, cont.resProvides!, cont.resConsumes!, `stage "${stage.name}" handoff`);
      outExtractors = mergeExtractors(cont.answerExtractors!, pipeline.space.responseExtractors, cont.resConsumes!, cont.resProvides!);
    }

    const discovered = prepareOutboundFacts(stageState, outFacts, outExtractors);
    for (const stream of [...stageState.ownedStreams]) {
      if (discovered.streams.has(stream)) continue;
      if (stream.state === 'unopened' || stream.state === 'opened') {
        throw new Error(`Stage "${stage.name}" exited with unfulfilled stream custody`);
      }
      if (stream.state === 'err-delivered') discardManagedStream(stageState, stream, false);
    }

    // Transfer handed-off continuation deferreds and remove the call only after
    // outbound validation passes so abnormal exit still cleans it up on throw.
    if (cont !== null) {
      cont.deferredSink.transferTo(deferredSink);
      stageState.activeCalls.delete(contPromise!);
      cont.testAnswer = null;
      cont.answerExtractors = null;
    }
    stageState.createdDeferreds.clear();

    return { facts: outFacts, extractors: outExtractors, streamsToTransfer: discovered.streams, fromOwner: stageState };
  } catch (error) {
    cleanupScopeAbnormalExit(stageState);
    throw error;
  }
};

const startEntryRun = <I, O, S>(
  caller: ScopeState,
  entry: Entry<I, O, S>,
  facts: I,
  runOptions: RunOptions<S>,
): Promise<O> => {
  const entryInternal = typeof entry === 'object' && entry !== null ? entryInternals.get(entry) : undefined;
  if (entryInternal === undefined) throw new Error('run() expects a checked Entry created by asEntry');

  const reqFacts = facts as Record<string, unknown>;
  const reqExtractors = entryInternal.pipeline.space.requestExtractors;
  if (caller.strict) assertExactSpec(reqFacts, entryInternal.pipeline.entry, 'entry');
  const discovered = prepareOutboundFacts(caller, reqFacts, reqExtractors);

  const runContext: RunContext = {
    entryInternal,
    services: runOptions.services,
    scopeServices: runOptions.scopeServices as ((services: unknown, stageName: string) => unknown) | undefined,
  };
  return launchChildCall(
    caller,
    'run',
    null,
    null,
    (childSignal, childSink) => executeStage(
      entryInternal.pipeline,
      0,
      reqFacts,
      reqExtractors,
      discovered.streams,
      caller,
      childSignal,
      runContext,
      childSink,
    ),
    entryInternal.pipeline.exit,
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

export const createHostScope = (options: HostScopeOptions): RootHostScope => {
  const strict = options.strict === true;
  const background: BackgroundSink = {
    submitBackground: (promise, context) => {
      const tracked = promise.catch(error => {
        options.onBackgroundError?.(error, context);
        throw error;
      });
      tracked.then(undefined, () => {});
      options.waitUntil(tracked);
    },
  };
  const rootState = createScopeState(strict, options.signal, background, null);
  return {
    ...makeHostMethods(rootState),
    close: () => closeHostState(rootState),
  };
};

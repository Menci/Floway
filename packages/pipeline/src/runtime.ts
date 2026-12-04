import {
  anchorManagedDeferred,
  createManagedDeferred,
  createManagedStream,
  DeferredSink,
  discardManagedStream,
  discoverHandles,
  EMPTY_DISCOVERED_HANDLES,
  getStreamInternal,
  isDeferred,
  isManagedStream,
  openManagedStream,
  readManagedDeferred,
  transferStreamOwnership,
} from './handles.ts';
import type {
  BackgroundSink,
  DiscoveredHandles,
  HandleOwner,
  ProducerLifecycle,
  StreamInternal,
} from './handles.ts';
import { createLogger, defaultLogSink } from './log.ts';
import type { Logger } from './log.ts';
import { deepFreeze, isPlainRecord, TEST_MODE } from './mode.ts';
import type { Result } from './result.ts';
import { edgeForTarget, EMPTY_CONSUMES, EMPTY_SPEC, entryInternals, required } from './types.ts';
import type {
  Deferred,
  Entry,
  EntryInternal,
  ExtractorMap,
  FactSpaceInternal,
  HostScope,
  HostScopeOptions,
  ManagedStream,
  NormalizedIntoEdge,
  NormalizedSpec,
  PipelineInternal,
  RawExtractor,
  RootHostScope,
  StageInternal,
  StreamCursor,
  WorkerScope,
} from './types.ts';

type CallKind = 'through' | 'into' | 'run';

interface CallRecord {
  readonly kind: CallKind;
  readonly resProvides: NormalizedSpec | null;
  readonly resConsumes: readonly string[] | null;
  readonly deferredSink: DeferredSink;
  state: 'pending' | 'fulfilled' | 'rejected';
  discarded: boolean;
  // Populated only in TEST_MODE for open-set continuation verification.
  testAnswer: Record<string, unknown> | null;
  answerExtractors: ExtractorMap | null;
  transferredStreams: Set<StreamInternal> | null;
  discardResolve: (() => void) | null;
  discardReject: ((reason: unknown) => void) | null;
}

interface ScopeState extends HandleOwner {
  readonly signal: AbortSignal;
  readonly activeCalls: Map<Promise<unknown>, CallRecord>;
  readonly callControllers: WeakMap<Promise<unknown>, AbortController>;
  readonly resolveLog: () => Logger;
  closed: boolean;
}

interface StageResult {
  readonly facts: Record<string, unknown>;
  readonly extractors: ExtractorMap;
  readonly streamsToTransfer: Set<StreamInternal>;
  readonly fromOwner: ScopeState;
}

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
}

const assertOpen = (state: ScopeState, op: string): void => {
  if (state.closed) throw new Error(`Cannot call ${op} on an exited or closed scope`);
};

const assertPlainRecord: (value: unknown, context: string) => asserts value is Record<string, unknown> = (value, context) => {
  if (!isPlainRecord(value)) throw new Error(`Expected plain fact record at ${context}`);
};

const checkExactSpec = (facts: unknown, spec: NormalizedSpec, context: string): void => {
  assertPlainRecord(facts, context);
  for (const [key, presence] of spec) {
    if (presence === required && !Object.hasOwn(facts, key)) {
      throw new Error(`Missing required key "${key}" at ${context}`);
    }
  }
  for (const key of Object.keys(facts)) {
    if (!spec.has(key)) throw new Error(`Undeclared key "${key}" at ${context}`);
  }
};

const checkHandoff = (
  outFacts: unknown,
  inFacts: Record<string, unknown>,
  provides: NormalizedSpec,
  consumes: readonly string[],
  context: string,
): void => {
  assertPlainRecord(outFacts, context);
  const consumeSet = new Set(consumes);

  for (const key of consumeSet) {
    if (!provides.has(key) && Object.hasOwn(outFacts, key)) {
      throw new Error(`Consumed key "${key}" must be absent after handoff at ${context}`);
    }
  }
  for (const [key, presence] of provides) {
    if (presence === required && !Object.hasOwn(outFacts, key)) {
      throw new Error(`Required provided key "${key}" missing at ${context}`);
    }
  }
  for (const key of Object.keys(inFacts)) {
    if (!consumeSet.has(key)) {
      if (!Object.hasOwn(outFacts, key)) {
        throw new Error(`Non-consumed key "${key}" was dropped across handoff at ${context}`);
      }
      if (!provides.has(key) && !Object.is(outFacts[key], inFacts[key])) {
        throw new Error(`Open-set key "${key}" was not preserved across handoff at ${context}`);
      }
    }
  }
  for (const key of Object.keys(outFacts)) {
    if (!provides.has(key) && (!Object.hasOwn(inFacts, key) || consumeSet.has(key))) {
      throw new Error(`Undeclared key "${key}" introduced during handoff at ${context}`);
    }
  }
};

const mergeExtractors = (
  active: ExtractorMap,
  writeExtractors: ExtractorMap,
  consumes: readonly string[],
  provides: NormalizedSpec,
  entrySpec?: NormalizedSpec,
): ExtractorMap => {
  if (active === writeExtractors) return active;

  let next: Map<string, RawExtractor> | null = null;
  const mutable = (): Map<string, RawExtractor> => (next ??= new Map(active));

  for (const key of consumes) {
    if (active.has(key) && !provides.has(key)) mutable().delete(key);
  }
  for (const [key, presence] of provides) {
    const replacement = writeExtractors.get(key);
    if (replacement !== undefined) {
      if (active.get(key) !== replacement) mutable().set(key, replacement);
    } else if ((presence === required || consumes.includes(key)) && active.has(key)) {
      mutable().delete(key);
    }
  }
  if (entrySpec !== undefined) {
    for (const key of entrySpec.keys()) {
      const targetFn = writeExtractors.get(key);
      if (targetFn !== undefined && active.get(key) !== targetFn) mutable().set(key, targetFn);
    }
  }
  return next ?? active;
};

const prepareOutboundFacts = (owner: ScopeState, facts: Record<string, unknown>, extractors: ExtractorMap): DiscoveredHandles => {
  const discovered = !TEST_MODE && owner.ownedStreams.size === 0
    ? EMPTY_DISCOVERED_HANDLES
    : discoverHandles(facts, extractors);

  for (const stream of discovered.streams) {
    if (stream.owner !== owner) throw new Error('Cannot transfer ManagedStream: holder does not hold custody');
    if (stream.state !== 'unopened') {
      throw new Error(`Cannot transfer ManagedStream in "${stream.state}" state: only unopened streams may transfer`);
    }
  }
  if (TEST_MODE) deepFreeze(facts, discovered.rawObjects);
  return discovered;
};

const discardStreams = (owner: ScopeState, streams: Iterable<StreamInternal>): void => {
  for (const stream of streams) discardManagedStream(owner, stream, false);
};

const discardCallRecord = (owner: ScopeState, promise: Promise<unknown>, record: CallRecord): void => {
  owner.activeCalls.delete(promise);
  record.discarded = true;
  record.testAnswer = null;
  record.answerExtractors = null;

  if (record.state === 'pending') {
    promise.then(undefined, () => {});
    const discardPromise = new Promise<void>((resolve, reject) => {
      record.discardResolve = resolve;
      record.discardReject = reject;
    });
    owner.background.submitBackground(discardPromise, 'discarded pending call');
    return;
  }

  if (record.state === 'fulfilled') {
    if (record.transferredStreams !== null) {
      discardStreams(owner, record.transferredStreams);
      record.transferredStreams = null;
    }
    // A fulfilled `scope.run()` inside a stage or producer may have handed a
    // Deferred to its caller; transfer custody upward so reading it later does
    // not double-report an unread panic.
    if (record.kind === 'run' && owner.deferredSink !== null) {
      record.deferredSink.transferTo(owner.deferredSink);
    } else {
      record.deferredSink.anchorAll();
    }
  }
};

const cleanupScopeAbnormalExit = (state: ScopeState): void => {
  state.closed = true;
  discardStreams(state, [...state.ownedStreams]);
  for (const [promise, record] of [...state.activeCalls.entries()]) discardCallRecord(state, promise, record);
  for (const deferred of state.createdDeferreds) anchorManagedDeferred(deferred);
  state.createdDeferreds.clear();
};

const checkProducerNormalExit = (state: ScopeState): void => {
  state.closed = true;
  if (state.activeCalls.size > 0) {
    throw new Error(`Producer exited with ${state.activeCalls.size} undiscarded child call(s)`);
  }
  for (const stream of [...state.ownedStreams]) {
    if (stream.state === 'unopened' || stream.state === 'opened') {
      throw new Error('Producer exited with unfulfilled stream custody');
    }
    if (stream.state === 'err-delivered') discardManagedStream(state, stream, false);
  }
  const activeSink = state.deferredSink?.resolve() ?? null;
  if (activeSink === null || activeSink.anchored) {
    for (const deferred of state.createdDeferreds) anchorManagedDeferred(deferred);
  }
  state.createdDeferreds.clear();
};

const createScopeState = (
  signal: AbortSignal,
  background: BackgroundSink,
  resolveLog: () => Logger,
  deferredSink: DeferredSink | null,
): ScopeState => ({
  signal,
  ownedStreams: new Set(),
  createdDeferreds: new Set(),
  deferredSink,
  background,
  activeCalls: new Map(),
  callControllers: new WeakMap(),
  resolveLog,
  closed: false,
});

export const createHostScope = (options: HostScopeOptions): RootHostScope => {
  const rootLog = createLogger(options.log ?? defaultLogSink);
  const background: BackgroundSink = {
    submitBackground: (promise, context) => {
      const tracked = promise.catch(error => {
        rootLog.error(`Background ${context} failed`, error);
        throw error;
      });
      tracked.then(undefined, () => {});
      options.waitUntil(tracked);
    },
  };

  const makeHostMethods = (state: ScopeState): HostScope => {
    function read<T>(deferred: Deferred<T>): Promise<T>;
    function read<T, E>(stream: ManagedStream<T, E>): StreamCursor<T, E>;
    function read(target: Deferred<unknown> | ManagedStream<unknown, unknown>): Promise<unknown> | StreamCursor<unknown, unknown> {
      assertOpen(state, 'read');
      if (isDeferred(target)) return readManagedDeferred(target);
      if (isManagedStream(target)) return openManagedStream(state, target);
      throw new Error('Invalid target passed to read: expected a Deferred or ManagedStream');
    }

    const discardCall = (call: Promise<unknown>): void => {
      assertOpen(state, 'discard');
      const record = state.activeCalls.get(call);
      if (record === undefined) throw new Error('Invalid or already-discarded call passed to discard');
      discardCallRecord(state, call, record);
    };

    return {
      signal: state.signal,
      read,
      discard: target => {
        assertOpen(state, 'discard');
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
        assertOpen(state, 'abort');
        const controller = state.callControllers.get(call);
        if (controller === undefined) throw new Error('Invalid call key passed to abort');
        if (reason !== undefined) controller.abort(reason);
        else controller.abort();
        return { discard: () => discardCall(call) };
      },
      run: (entry, facts, runOptions) => {
        assertOpen(state, 'run');
        return startEntryRun(state, entry, facts, runOptions);
      },
    };
  };

  const launchChildCall = (
    caller: ScopeState,
    kind: CallKind,
    resProvides: NormalizedSpec | null,
    resConsumes: readonly string[] | null,
    executeChild: (childSignal: AbortSignal, deferredSink: DeferredSink) => Promise<StageResult>,
    validateRootExitSpec?: NormalizedSpec,
  ): Promise<Record<string, unknown>> => {
    const ownController = new AbortController();
    const childSignal = AbortSignal.any([caller.signal, ownController.signal]);

    let resolveCall!: (value: Record<string, unknown>) => void;
    let rejectCall!: (reason: unknown) => void;
    const callPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolveCall = resolve;
      rejectCall = reject;
    });

    const deferredSink = new DeferredSink();
    const record: CallRecord = {
      kind,
      resProvides,
      resConsumes,
      deferredSink,
      state: 'pending',
      discarded: false,
      testAnswer: null,
      answerExtractors: null,
      transferredStreams: null,
      discardResolve: null,
      discardReject: null,
    };

    caller.activeCalls.set(callPromise, record);
    caller.callControllers.set(callPromise, ownController);

    const failCall = (error: unknown): void => {
      record.state = 'rejected';
      record.deferredSink.anchorAll();
      if (record.discarded) record.discardReject?.(error);
      rejectCall(error);
    };

    void executeChild(childSignal, deferredSink).then(result => {
      if (validateRootExitSpec !== undefined && TEST_MODE) {
        try {
          checkExactSpec(result.facts, validateRootExitSpec, 'entry exit');
        } catch (exitError) {
          discardStreams(result.fromOwner, result.streamsToTransfer);
          failCall(exitError);
          return;
        }
      }

      record.state = 'fulfilled';
      if (record.discarded) {
        discardStreams(result.fromOwner, result.streamsToTransfer);
        record.deferredSink.anchorAll();
        record.discardResolve?.();
        resolveCall(result.facts);
        return;
      }

      if (result.streamsToTransfer.size > 0) {
        const transferred = new Set<StreamInternal>();
        for (const stream of result.streamsToTransfer) {
          transferStreamOwnership(result.fromOwner, caller, stream);
          transferred.add(stream);
        }
        record.transferredStreams = transferred;
      }
      if (TEST_MODE) record.testAnswer = result.facts;
      record.answerExtractors = result.extractors;
      resolveCall(result.facts);
    }, failCall);

    return callPromise;
  };

  const buildProducerScope = (
    state: ScopeState,
    runContext: RunContext,
    continuation: ContinuationContext | null,
  ): Record<string, unknown> => {
    const createChildProducer = (): { scope: Record<string, unknown>; state: ScopeState; lifecycle: ProducerLifecycle } => {
      const childState = createScopeState(state.signal, background, state.resolveLog, state.deferredSink);
      return {
        scope: buildProducerScope(childState, runContext, continuation),
        state: childState,
        lifecycle: {
          checkNormalExit: () => checkProducerNormalExit(childState),
          cleanupAbnormalExit: () => cleanupScopeAbnormalExit(childState),
        },
      };
    };

    const scopeObj: Record<string, unknown> = {
      ...makeHostMethods(state),
      get log(): Logger { return state.resolveLog(); },
      services: runContext.services,
      detach: (worker: (scope: WorkerScope<unknown>) => void | Promise<void>): void => {
        assertOpen(state, 'detach');
        const workerScope: WorkerScope<unknown> = Object.freeze({
          get log(): Logger { return state.resolveLog(); },
          services: runContext.services,
        });
        let armed = false;
        const work = Promise.resolve().then(() => (armed ? worker(workerScope) : undefined));
        background.submitBackground(work, 'detached worker');
        armed = true;
      },
      createStream: <T, E>(factory: (scope: unknown) => AsyncIterable<Result<T, E>>): ManagedStream<T, E> => {
        assertOpen(state, 'createStream');
        const { scope, lifecycle } = createChildProducer();
        return createManagedStream(state, factory, scope, lifecycle);
      },
      wrapStream: <TIn, EIn, TOut, EOut>(
        source: ManagedStream<TIn, EIn>,
        factory: (cursor: StreamCursor<TIn, EIn>, scope: unknown) => AsyncIterable<Result<TOut, EOut>>,
      ): ManagedStream<TOut, EOut> => {
        assertOpen(state, 'wrapStream');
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
        assertOpen(state, 'createDeferred');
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
        assertOpen(state, label);
        if (TEST_MODE) {
          checkHandoff(nextFacts, continuation.testInputFacts!, reqProvides, reqConsumes, `stage "${continuation.stage.name}" ${label}()`);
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
    let stageLog: Logger | null = null;
    const stageState = createScopeState(
      signal,
      background,
      () => (stageLog ??= rootLog.child({ stage: stage.name })),
      deferredSink,
    );

    const continuation: ContinuationContext | null = stage.detail.kind === 'terminal'
      ? null
      : { pipeline, stageIndex, stage, reqExtractors, testInputFacts: TEST_MODE ? reqFacts : null };
    const stageScope = buildProducerScope(stageState, runContext, continuation);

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
        if (TEST_MODE) checkExactSpec(outFacts, stage.returnSpec, `stage "${stage.name}" return`);
        outExtractors = pipeline.space.responseExtractors;
      } else {
        if (TEST_MODE) checkHandoff(outFacts, cont.testAnswer!, cont.resProvides!, cont.resConsumes!, `stage "${stage.name}" handoff`);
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
    runOptions: { readonly services: S },
  ): Promise<O> => {
    const entryInternal = typeof entry === 'object' && entry !== null ? entryInternals.get(entry) : undefined;
    if (entryInternal === undefined) throw new Error('run() expects a checked Entry created by asEntry');

    const reqFacts = facts as Record<string, unknown>;
    const reqExtractors = entryInternal.pipeline.space.requestExtractors;
    if (TEST_MODE) checkExactSpec(reqFacts, entryInternal.pipeline.entry, 'entry');
    const discovered = prepareOutboundFacts(caller, reqFacts, reqExtractors);

    const runContext: RunContext = { entryInternal, services: runOptions.services };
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

  const rootState = createScopeState(options.signal, background, () => rootLog, null);

  const close = (): void => {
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

  return { ...makeHostMethods(rootState), close };
};

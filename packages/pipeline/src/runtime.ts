import {
  anchorManagedDeferred,
  createManagedDeferred,
  createManagedStream,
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
  DeferredInternal,
  DiscoveredHandles,
  HandleOwner,
  ProducerLifecycle,
  StreamInternal,
} from './handles.ts';
import { createLogger, defaultLogSink } from './log.ts';
import type { Logger } from './log.ts';
import { deepFreeze, isPlainRecord, TEST_MODE } from './mode.ts';
import type { Result } from './result.ts';
import { entryInternals, optional, required } from './types.ts';
import type {
  AbortHandle,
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
  RunOptions,
  StageInternal,
  StreamCursor,
  WorkerScope,
} from './types.ts';

type CallKind = 'through' | 'into' | 'run';

interface CallRecord {
  readonly kind: CallKind;
  readonly promise: Promise<unknown>;
  readonly resProvides: NormalizedSpec | null;
  readonly resConsumes: readonly string[] | null;
  readonly resWriteSpace: FactSpaceInternal | null;
  readonly subtreeDeferreds: Set<DeferredInternal>;
  state: 'pending' | 'fulfilled' | 'rejected';
  discarded: boolean;
  // Populated only in TEST_MODE for open-set continuation verification.
  testAnswer: Record<string, unknown> | null;
  // Populated only on cross-space calls with colliding optional response provides in production.
  resOptionalSnapshot: ReadonlyMap<string, unknown> | null;
  answerExtractors: ExtractorMap | null;
  transferredStreams: Set<StreamInternal> | null;
  discardResolve: (() => void) | null;
  discardReject: ((reason: unknown) => void) | null;
}

interface ScopeState extends HandleOwner {
  readonly signal: AbortSignal;
  readonly activeCalls: Map<Promise<unknown>, CallRecord>;
  readonly callControllers: WeakMap<Promise<unknown>, AbortController>;
  readonly parentCallRecords: readonly CallRecord[];
  readonly log: Logger;
  closed: boolean;
}

interface StageResult {
  readonly facts: Record<string, unknown>;
  readonly extractors: ExtractorMap;
  readonly streamsToTransfer: Set<StreamInternal>;
  readonly fromOwner: ScopeState;
}

interface ContinuationContext {
  readonly kind: 'through' | 'into';
  readonly pipeline: PipelineInternal;
  readonly stageIndex: number;
  readonly stage: StageInternal;
  readonly reqExtractors: ExtractorMap;
  readonly testInputFacts: Record<string, unknown> | null;
  readonly reqOptionalSnapshots: ReadonlyMap<string, ReadonlyMap<string, unknown>> | null;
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

// Snapshot only colliding optional-provides keys across spaces so production retains no full fact copy.
const snapshotCollidingOptionalKeys = (
  active: ExtractorMap,
  spaceExtractors: ExtractorMap,
  provides: NormalizedSpec,
  consumes: readonly string[],
  facts: Record<string, unknown>,
): ReadonlyMap<string, unknown> | null => {
  if (active === spaceExtractors) return null;
  let snapshot: Map<string, unknown> | null = null;
  for (const [key, presence] of provides) {
    if (
      presence === optional
      && !consumes.includes(key)
      && active.get(key) !== spaceExtractors.get(key)
      && Object.hasOwn(facts, key)
    ) {
      snapshot ??= new Map();
      snapshot.set(key, facts[key]);
    }
  }
  return snapshot;
};

const updateExtractorsForWrite = (
  active: ExtractorMap,
  writeSpace: FactSpaceInternal,
  direction: 'request' | 'response',
  consumes: readonly string[],
  provides: NormalizedSpec,
  facts: Record<string, unknown>,
  prevFacts: Record<string, unknown> | null,
  prevSnapshot: ReadonlyMap<string, unknown> | null,
): ExtractorMap => {
  const spaceExtractors = direction === 'request' ? writeSpace.requestExtractors : writeSpace.responseExtractors;
  if (active === spaceExtractors) return active;

  let next: Map<string, RawExtractor> | null = null;
  const ensureMutable = (): Map<string, RawExtractor> => (next ??= new Map(active));

  for (const key of consumes) {
    if (active.has(key) && !provides.has(key)) ensureMutable().delete(key);
  }
  for (const [key, presence] of provides) {
    let written: boolean;
    if (presence === required) {
      written = true;
    } else if (!Object.hasOwn(facts, key)) {
      written = false;
    } else if (consumes.includes(key)) {
      written = true;
    } else if (prevFacts !== null) {
      written = !Object.hasOwn(prevFacts, key) || !Object.is(facts[key], prevFacts[key]);
    } else if (prevSnapshot?.has(key)) {
      written = !Object.is(facts[key], prevSnapshot.get(key));
    } else {
      written = true;
    }
    if (!written) continue;

    const replacement = spaceExtractors.get(key);
    if (active.get(key) !== replacement) {
      const map = ensureMutable();
      if (replacement === undefined) map.delete(key);
      else map.set(key, replacement);
    }
  }
  return next ?? active;
};

const resolveTargetEntryExtractors = (
  active: ExtractorMap,
  targetPipeline: PipelineInternal,
  nextFacts: Record<string, unknown>,
): ExtractorMap => {
  const targetExtractors = targetPipeline.space.requestExtractors;
  if (active === targetExtractors) return active;
  let next: Map<string, RawExtractor> | null = null;
  const ensureMutable = (): Map<string, RawExtractor> => (next ??= new Map(active));

  for (const key of targetPipeline.entry.keys()) {
    const targetFn = targetExtractors.get(key);
    if (active.get(key) !== targetFn) {
      const map = ensureMutable();
      if (targetFn === undefined) map.delete(key);
      else map.set(key, targetFn);
    }
  }
  for (const [key, targetFn] of targetExtractors) {
    if (!Object.hasOwn(nextFacts, key) && active.get(key) !== targetFn) {
      ensureMutable().set(key, targetFn);
    }
  }
  return next ?? active;
};

const overlayNonPresentExtractors = (
  active: ExtractorMap,
  targetExtractors: ExtractorMap,
  presentFacts: Record<string, unknown>,
): ExtractorMap => {
  if (active === targetExtractors) return active;
  let next: Map<string, RawExtractor> | null = null;
  for (const [key, fn] of targetExtractors) {
    if (!Object.hasOwn(presentFacts, key) && active.get(key) !== fn) {
      next ??= new Map(active);
      next.set(key, fn);
    }
  }
  return next ?? active;
};

const prepareOutboundFacts = (
  owner: ScopeState,
  facts: Record<string, unknown>,
  extractors: ExtractorMap,
): DiscoveredHandles => {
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

const teardownOwnedStreams = (state: ScopeState): void => {
  for (const stream of [...state.ownedStreams]) {
    discardManagedStream(state, stream, false);
  }
};

const discardCallRecord = (owner: ScopeState, record: CallRecord): void => {
  owner.activeCalls.delete(record.promise);
  record.discarded = true;
  record.testAnswer = null;
  record.resOptionalSnapshot = null;
  record.answerExtractors = null;

  if (record.state === 'pending') {
    record.promise.then(undefined, () => {});
    const discardPromise = new Promise<void>((resolve, reject) => {
      record.discardResolve = resolve;
      record.discardReject = reject;
    });
    owner.background.submitBackground(discardPromise, 'discarded pending call');
    return;
  }

  if (record.state === 'fulfilled') {
    if (record.transferredStreams !== null) {
      for (const stream of record.transferredStreams) discardManagedStream(owner, stream, false);
      record.transferredStreams = null;
    }
    for (const deferred of record.subtreeDeferreds) anchorManagedDeferred(deferred);
    record.subtreeDeferreds.clear();
  }
};

const cleanupScopeAbnormalExit = (state: ScopeState): void => {
  state.closed = true;
  teardownOwnedStreams(state);
  for (const record of [...state.activeCalls.values()]) discardCallRecord(state, record);
  for (const deferred of state.createdDeferreds) anchorManagedDeferred(deferred);
};

const checkProducerNormalExit = (state: ScopeState): void => {
  state.closed = true;
  if (state.activeCalls.size > 0) {
    throw new Error(`Producer exited with ${state.activeCalls.size} undiscarded child call(s)`);
  }
  for (const stream of state.ownedStreams) {
    if (stream.state === 'unopened' || stream.state === 'opened') {
      throw new Error('Producer exited with unfulfilled stream custody');
    }
  }
  for (const stream of [...state.ownedStreams]) {
    if (stream.state === 'err-delivered') discardManagedStream(state, stream, false);
  }
  for (const deferred of state.createdDeferreds) anchorManagedDeferred(deferred);
};

const createScopeState = (
  signal: AbortSignal,
  background: BackgroundSink,
  log: Logger,
  parentCallRecords: readonly CallRecord[],
): ScopeState => ({
  signal,
  ownedStreams: new Set(),
  createdDeferreds: new Set(),
  background,
  activeCalls: new Map(),
  callControllers: new WeakMap(),
  parentCallRecords,
  log,
  closed: false,
  registerDeferred: deferred => {
    for (const call of parentCallRecords) call.subtreeDeferreds.add(deferred);
  },
});

const createHostScopeImpl = (
  state: ScopeState,
  startRun: <I, O, S>(caller: ScopeState, entry: Entry<I, O, S>, facts: I, options: RunOptions<S>) => Promise<O>,
): HostScope => {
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
    discardCallRecord(state, record);
  };

  const discard = (target: Promise<unknown> | ManagedStream<unknown, unknown>): void => {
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
  };

  const abort = (call: Promise<unknown>, reason?: unknown): AbortHandle => {
    assertOpen(state, 'abort');
    const controller = state.callControllers.get(call);
    if (controller === undefined) throw new Error('Invalid call key passed to abort');
    if (reason !== undefined) controller.abort(reason);
    else controller.abort();
    return { discard: () => discardCall(call) };
  };

  const run = <I, O, S>(entry: Entry<I, O, S>, facts: I, options: RunOptions<S>): Promise<O> => {
    assertOpen(state, 'run');
    return startRun(state, entry, facts, options);
  };

  return { signal: state.signal, read, discard, abort, run };
};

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

  const launchChildCall = (
    caller: ScopeState,
    kind: CallKind,
    resProvides: NormalizedSpec | null,
    resConsumes: readonly string[] | null,
    resWriteSpace: FactSpaceInternal | null,
    executeChild: (childSignal: AbortSignal, callRecord: CallRecord) => Promise<StageResult>,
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

    const record: CallRecord = {
      kind,
      promise: callPromise,
      resProvides,
      resConsumes,
      resWriteSpace,
      subtreeDeferreds: new Set(),
      state: 'pending',
      discarded: false,
      testAnswer: null,
      resOptionalSnapshot: null,
      answerExtractors: null,
      transferredStreams: null,
      discardResolve: null,
      discardReject: null,
    };

    caller.activeCalls.set(callPromise, record);
    caller.callControllers.set(callPromise, ownController);

    const failCall = (error: unknown): void => {
      record.state = 'rejected';
      for (const deferred of record.subtreeDeferreds) anchorManagedDeferred(deferred);
      record.subtreeDeferreds.clear();
      if (record.discarded) record.discardReject?.(error);
      rejectCall(error);
    };

    void executeChild(childSignal, record).then(
      result => {
        if (validateRootExitSpec !== undefined && TEST_MODE) {
          try {
            checkExactSpec(result.facts, validateRootExitSpec, 'entry exit');
          } catch (exitError) {
            for (const stream of result.streamsToTransfer) discardManagedStream(result.fromOwner, stream, false);
            failCall(exitError);
            return;
          }
        }

        record.state = 'fulfilled';
        if (record.discarded) {
          for (const stream of result.streamsToTransfer) discardManagedStream(result.fromOwner, stream, false);
          for (const deferred of record.subtreeDeferreds) anchorManagedDeferred(deferred);
          record.subtreeDeferreds.clear();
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
        if (TEST_MODE) {
          record.testAnswer = result.facts;
        } else if (resWriteSpace !== null && resProvides !== null && resConsumes !== null) {
          record.resOptionalSnapshot = snapshotCollidingOptionalKeys(
            result.extractors,
            resWriteSpace.responseExtractors,
            resProvides,
            resConsumes,
            result.facts,
          );
        }
        record.answerExtractors = result.extractors;
        resolveCall(result.facts);
      },
      failCall,
    );

    return callPromise;
  };

  const buildProducerScope = (
    state: ScopeState,
    runContext: RunContext,
    continuation: ContinuationContext | null,
  ): Record<string, unknown> => {
    const createChildProducer = (): { scope: Record<string, unknown>; state: ScopeState; lifecycle: ProducerLifecycle } => {
      const childState = createScopeState(state.signal, background, state.log, state.parentCallRecords);
      const childScope = buildProducerScope(childState, runContext, continuation);
      return {
        scope: childScope,
        state: childState,
        lifecycle: {
          checkNormalExit: () => checkProducerNormalExit(childState),
          cleanupAbnormalExit: () => cleanupScopeAbnormalExit(childState),
        },
      };
    };

    const scopeObj: Record<string, unknown> = {
      ...createHostScopeImpl(state, startEntryRun),
      log: state.log,
      services: runContext.services,
      detach: (worker: (scope: WorkerScope<unknown>) => void | Promise<void>): void => {
        assertOpen(state, 'detach');
        const workerScope: WorkerScope<unknown> = Object.freeze({ log: state.log, services: runContext.services });
        background.submitBackground(Promise.resolve().then(() => worker(workerScope)), 'detached worker');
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
      const makeContinuationCall = (
        callKind: 'through' | 'into',
        label: string,
        snapshotKey: string,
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
        const updated = updateExtractorsForWrite(
          continuation.reqExtractors,
          writeSpace,
          'request',
          reqConsumes,
          reqProvides,
          nextFacts,
          continuation.testInputFacts,
          continuation.reqOptionalSnapshots?.get(snapshotKey) ?? null,
        );
        const childExtractors = callKind === 'into'
          ? resolveTargetEntryExtractors(updated, targetPipeline, nextFacts)
          : updated;
        const discovered = prepareOutboundFacts(state, nextFacts, childExtractors);
        return launchChildCall(
          state,
          callKind,
          resProvides,
          resConsumes,
          continuation.pipeline.space,
          (childSignal, callRecord) => executeStage(
            targetPipeline,
            targetStageIndex,
            nextFacts,
            childExtractors,
            discovered.streams,
            state,
            childSignal,
            runContext,
            [...state.parentCallRecords, callRecord],
          ),
        );
      };

      if (continuation.kind === 'through') {
        const d = continuation.stage.detail as Extract<StageInternal['detail'], { kind: 'through' }>;
        scopeObj.next = makeContinuationCall(
          'through',
          'next',
          'next',
          d.request.provides,
          d.request.consumes,
          d.response.provides,
          d.response.consumes,
          continuation.pipeline.space,
          continuation.pipeline,
          continuation.stageIndex + 1,
        );
      } else {
        const targetMap = runContext.entryInternal.resolvedTargets.get(continuation.pipeline)!;
        const intoObj: Record<string, (facts: Record<string, unknown>) => Promise<Record<string, unknown>>> = {};
        const bindEdge = (edgeName: string, edge: NormalizedIntoEdge, targetPipeline: PipelineInternal): void => {
          intoObj[edgeName] = makeContinuationCall(
            'into',
            `into.${edgeName}`,
            edgeName,
            edge.request.provides,
            edge.request.consumes,
            edge.response.provides,
            edge.response.consumes,
            edge.targetSpace ?? targetPipeline.space,
            targetPipeline,
            0,
          );
        };
        if (continuation.stage.detail.kind === 'into-named') {
          for (const [edgeName, edge] of continuation.stage.detail.edges) bindEdge(edgeName, edge, targetMap.get(edgeName)!);
        } else if (continuation.stage.detail.kind === 'into-dynamic') {
          for (const [targetKey, targetPipeline] of targetMap) bindEdge(targetKey, continuation.stage.detail.edge, targetPipeline);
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
    parentCallRecords: readonly CallRecord[],
  ): Promise<StageResult> => {
    const stage = stageIndex < pipeline.stages.length ? pipeline.stages[stageIndex]! : pipeline.ending;
    const stageState = createScopeState(signal, background, rootLog.child({ stage: stage.name }), parentCallRecords);

    for (const stream of incomingStreams) transferStreamOwnership(fromOwner, stageState, stream);

    let reqOptionalSnapshots: Map<string, ReadonlyMap<string, unknown>> | null = null;
    if (!TEST_MODE && stage.detail.kind !== 'terminal') {
      const recordSnap = (key: string, writeSpace: FactSpaceInternal, provides: NormalizedSpec, consumes: readonly string[]): void => {
        const snap = snapshotCollidingOptionalKeys(reqExtractors, writeSpace.requestExtractors, provides, consumes, reqFacts);
        if (snap !== null) {
          reqOptionalSnapshots ??= new Map();
          reqOptionalSnapshots.set(key, snap);
        }
      };
      if (stage.detail.kind === 'through') {
        recordSnap('next', pipeline.space, stage.detail.request.provides, stage.detail.request.consumes);
      } else {
        const targetMap = runContext.entryInternal.resolvedTargets.get(pipeline)!;
        if (stage.detail.kind === 'into-named') {
          for (const [edgeName, edge] of stage.detail.edges) {
            recordSnap(edgeName, edge.targetSpace ?? targetMap.get(edgeName)!.space, edge.request.provides, edge.request.consumes);
          }
        } else if (stage.detail.kind === 'into-dynamic') {
          for (const [targetKey, targetPipeline] of targetMap) {
            recordSnap(targetKey, stage.detail.edge.targetSpace ?? targetPipeline.space, stage.detail.edge.request.provides, stage.detail.edge.request.consumes);
          }
        }
      }
    }

    const continuation: ContinuationContext | null = stage.detail.kind === 'terminal'
      ? null
      : {
          kind: stage.detail.kind === 'through' ? 'through' : 'into',
          pipeline,
          stageIndex,
          stage,
          reqExtractors,
          testInputFacts: TEST_MODE ? reqFacts : null,
          reqOptionalSnapshots,
        };

    const stageScope = buildProducerScope(stageState, runContext, continuation);

    try {
      const outFacts = await stage.execute(reqFacts, stageScope);
      stageState.closed = true;

      const continuations: CallRecord[] = [];
      for (const record of stageState.activeCalls.values()) {
        if (record.kind === 'run') throw new Error(`Stage "${stage.name}" exited with an undiscarded scope.run() call`);
        if (record.state !== 'fulfilled') {
          throw new Error(`Stage "${stage.name}" exited with an undiscarded ${record.state} child call`);
        }
        continuations.push(record);
      }
      if (continuations.length > 1) {
        throw new Error(`Stage "${stage.name}" exited with ${continuations.length} undiscarded fulfilled continuations`);
      }

      let outExtractors: ExtractorMap;
      let cont: CallRecord | null = null;
      if (continuations.length === 0) {
        if (stage.returnSpec === null) {
          throw new Error(`Stage "${stage.name}" returned in-place without a return declaration`);
        }
        if (TEST_MODE) checkExactSpec(outFacts, stage.returnSpec, `stage "${stage.name}" return`);
        outExtractors = pipeline.space.responseExtractors;
      } else {
        cont = continuations[0]!;
        const resProvides = cont.resProvides!;
        const resConsumes = cont.resConsumes!;
        if (TEST_MODE) checkHandoff(outFacts, cont.testAnswer!, resProvides, resConsumes, `stage "${stage.name}" handoff`);
        const updated = updateExtractorsForWrite(
          cont.answerExtractors!,
          pipeline.space,
          'response',
          resConsumes,
          resProvides,
          outFacts,
          cont.testAnswer,
          cont.resOptionalSnapshot,
        );
        outExtractors = overlayNonPresentExtractors(updated, pipeline.space.responseExtractors, outFacts);
      }

      const discovered = prepareOutboundFacts(stageState, outFacts, outExtractors);
      for (const stream of stageState.ownedStreams) {
        if (!discovered.streams.has(stream) && (stream.state === 'unopened' || stream.state === 'opened')) {
          throw new Error(`Stage "${stage.name}" exited with unfulfilled stream custody`);
        }
      }
      for (const stream of [...stageState.ownedStreams]) {
        if (!discovered.streams.has(stream) && stream.state === 'err-delivered') {
          discardManagedStream(stageState, stream, false);
        }
      }

      // Remove handed-off continuation only after outbound validation passes so abnormal exit still cleans it up on throw.
      if (cont !== null) {
        stageState.activeCalls.delete(cont.promise);
        cont.testAnswer = null;
        cont.resOptionalSnapshot = null;
        cont.answerExtractors = null;
      }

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
    if (TEST_MODE) checkExactSpec(reqFacts, entryInternal.pipeline.entry, 'entry');
    const discovered = prepareOutboundFacts(caller, reqFacts, reqExtractors);

    const runContext: RunContext = { entryInternal, services: runOptions.services };
    return launchChildCall(
      caller,
      'run',
      null,
      null,
      null,
      (childSignal, callRecord) => executeStage(
        entryInternal.pipeline,
        0,
        reqFacts,
        reqExtractors,
        discovered.streams,
        caller,
        childSignal,
        runContext,
        [...caller.parentCallRecords, callRecord],
      ),
      entryInternal.pipeline.exit,
    ) as Promise<O>;
  };

  const rootState = createScopeState(options.signal, background, rootLog, []);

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

    teardownOwnedStreams(rootState);
    for (const record of [...rootState.activeCalls.values()]) discardCallRecord(rootState, record);

    if (leakError !== null) throw leakError;
  };

  return { ...createHostScopeImpl(rootState, startEntryRun), close };
};

import { discardStreams } from './custody.ts';
import type { CallKind, CallRecord, ScopeState } from './custody.ts';
import { assertExactSpec } from '../assertions.ts';
import { DeferredSink } from '../handles/deferred.ts';
import { transferStreamOwnership } from '../handles/stream.ts';
import type { StreamInternal } from '../handles/stream.ts';
import type { ExtractorMap, NormalizedSpec } from '../spec.ts';

export interface StageResult {
  readonly facts: Record<string, unknown>;
  readonly extractors: ExtractorMap;
  readonly streamsToTransfer: Set<StreamInternal>;
  readonly fromOwner: ScopeState;
}

export const launchChildCall = (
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
    if (validateRootExitSpec !== undefined && caller.strict) {
      try {
        assertExactSpec(result.facts, validateRootExitSpec, 'entry exit');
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
    if (caller.strict) record.testAnswer = result.facts;
    record.answerExtractors = result.extractors;
    resolveCall(result.facts);
  }, failCall);

  return callPromise;
};

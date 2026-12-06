import { assertExactSpec } from './assertions.ts';
import { discardStreams } from './custody.ts';
import type { CallKind, CallRecord, ScopeState } from './custody.ts';
import { FutureSink } from '../future.ts';
import type { ExtractorMap, NormalizedSpec } from '../spec.ts';
import { transferStreamOwnership } from '../stream.ts';
import type { StreamInternal } from '../stream.ts';

export interface StageResult {
  readonly response: Record<string, unknown>;
  readonly extractors: ExtractorMap;
  readonly streamsToTransfer: Set<StreamInternal>;
  readonly fromOwner: ScopeState;
}

export const launchChildCall = (
  caller: ScopeState,
  kind: CallKind,
  resProvides: NormalizedSpec | null,
  resConsumes: readonly string[] | null,
  executeChild: (childSignal: AbortSignal, futureSink: FutureSink) => Promise<StageResult>,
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

  const futureSink = new FutureSink();
  const record: CallRecord = {
    kind,
    resProvides,
    resConsumes,
    futureSink,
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
    record.futureSink.anchorAll();
    if (record.discarded) record.discardReject?.(error);
    rejectCall(error);
  };

  void executeChild(childSignal, futureSink).then(result => {
    if (validateRootExitSpec !== undefined && caller.assertions) {
      try {
        assertExactSpec(result.response, validateRootExitSpec, 'pipeline exit');
      } catch (exitError) {
        discardStreams(result.fromOwner, result.streamsToTransfer);
        failCall(exitError);
        return;
      }
    }

    record.state = 'fulfilled';
    if (record.discarded) {
      discardStreams(result.fromOwner, result.streamsToTransfer);
      record.futureSink.anchorAll();
      record.discardResolve?.();
      resolveCall(result.response);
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
    if (caller.assertions) record.testAnswer = result.response;
    record.answerExtractors = result.extractors;
    resolveCall(result.response);
  }, failCall);

  return callPromise;
};

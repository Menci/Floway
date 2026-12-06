import { assertExactSpec } from './assertions.ts';
import { discardResources } from './custody.ts';
import type { CallKind, CallRecord, ScopeState } from './custody.ts';
import { FutureSink } from '../future.ts';
import { transferResourceOwnership } from '../resource.ts';
import type { ResourceInternal } from '../resource.ts';
import type { NormalizedSpec } from '../spec.ts';

export interface StageResult {
  readonly response: Record<string, unknown>;
  readonly resourcesToTransfer: ReadonlySet<ResourceInternal>;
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
    transferredResources: null,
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
        discardResources(result.fromOwner, result.resourcesToTransfer);
        failCall(exitError);
        return;
      }
    }

    record.state = 'fulfilled';
    if (record.discarded) {
      discardResources(result.fromOwner, result.resourcesToTransfer);
      record.futureSink.anchorAll();
      record.discardResolve?.();
      resolveCall(result.response);
      return;
    }

    if (result.resourcesToTransfer.size > 0) {
      const transferred = new Set<ResourceInternal>();
      for (const resource of result.resourcesToTransfer) {
        transferResourceOwnership(result.fromOwner, caller, resource);
        transferred.add(resource);
      }
      record.transferredResources = transferred;
    }
    if (caller.assertions) record.testAnswer = result.response;
    resolveCall(result.response);
  }, failCall);

  return callPromise;
};

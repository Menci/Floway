import { assertExactSpec } from './assertions.ts';
import { discardResources } from './custody.ts';
import type { CallKind, CallRecord, ScopeState } from './custody.ts';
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
  executeChild: (childSignal: AbortSignal) => Promise<StageResult>,
  validateRootResponseSpec?: NormalizedSpec,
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
    resProvides,
    resConsumes,
    state: 'pending',
    cancelled: false,
    testAnswer: null,
    transferredResources: null,
    cancelResolve: null,
    cancelReject: null,
  };

  caller.activeCalls.set(callPromise, record);
  caller.callControllers.set(callPromise, ownController);

  const failCall = (error: unknown): void => {
    record.state = 'rejected';
    if (record.cancelled) record.cancelReject?.(error);
    rejectCall(error);
  };

  void executeChild(childSignal).then(result => {
    if (validateRootResponseSpec !== undefined && caller.assertions) {
      try {
        assertExactSpec(result.response, validateRootResponseSpec, 'pipeline response');
      } catch (responseError) {
        discardResources(result.fromOwner, result.resourcesToTransfer);
        failCall(responseError);
        return;
      }
    }

    record.state = 'fulfilled';
    if (record.cancelled) {
      discardResources(result.fromOwner, result.resourcesToTransfer);
      record.cancelResolve?.();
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

// Per-attempt retention controller for `onClientDisconnect: 'complete'`,
// exposing `AttemptRetentionControl` via `UpstreamServices.attemptRetention`.
//
// `scopeSignal` carries all attempt cancellations while `clientSignal` isolates
// foreground disconnects: while armed, a `scopeSignal` abort with
// `clientSignal.aborted === true` retains `signal` under `drainTimeoutMs` and
// invokes `onRetained` synchronously so callers can detach resources before
// teardown proceeds; non-client cancellations (`clientSignal.aborted === false`)
// and unarmed aborts propagate to `signal` immediately.

export interface AttemptRetentionControl {
  /**
   * True once the foreground client has disconnected or hard-interrupted the
   * current turn, even while the retained attempt signal remains live.
   */
  readonly foregroundAborted: boolean;
  /**
   * Called immediately before transmitting an upstream wire request. Arms
   * disconnect retention for the active wire call.
   */
  readonly arm: () => void;
  /**
   * Called when an upstream wire call ends unsuccessfully (transport error,
   * non-2xx HTTP status, or failed WS attempt). If the foreground client has
   * already disconnected, aborts the attempt signal immediately so retry and
   * fallback stages stop via `scope.signal`.
   */
  readonly disarm: () => void;
}

export interface AttemptRetentionOptions {
  readonly scopeSignal: AbortSignal;
  readonly clientSignal: AbortSignal;
  readonly drainTimeoutMs: number;
  readonly onRetained?: () => void;
  readonly onTimeout?: (error: Error) => void;
}

export interface AttemptRetentionController {
  readonly signal: AbortSignal;
  readonly control: AttemptRetentionControl;
  readonly retained: boolean;
  readonly abort: (reason?: unknown) => void;
  readonly dispose: () => void;
}

export const createAttemptRetentionController = (
  options: AttemptRetentionOptions,
): AttemptRetentionController => {
  const { scopeSignal, clientSignal } = options;
  const attemptController = new AbortController();

  let armed = false;
  let retained = false;
  let disposed = false;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;

  const clearDrainTimer = (): void => {
    if (drainTimer !== null) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
  };

  const abortAttempt = (reason?: unknown): void => {
    clearDrainTimer();
    attemptController.abort(reason);
  };

  const onScopeAbort = (): void => {
    if (armed && clientSignal.aborted) {
      retained = true;
      drainTimer = setTimeout(() => {
        drainTimer = null;
        const timeoutError = new Error('Client disconnect drain timeout');
        abortAttempt(timeoutError);
        options.onTimeout?.(timeoutError);
      }, options.drainTimeoutMs);
      options.onRetained?.();
      return;
    }
    abortAttempt(scopeSignal.reason);
  };

  if (scopeSignal.aborted) {
    abortAttempt(scopeSignal.reason);
  } else {
    scopeSignal.addEventListener('abort', onScopeAbort, { once: true });
  }

  const arm = (): void => {
    if (disposed || attemptController.signal.aborted) return;
    armed = true;
  };

  const disarm = (): void => {
    if (disposed) return;
    armed = false;
    if (clientSignal.aborted) {
      abortAttempt(clientSignal.reason);
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    armed = false;
    scopeSignal.removeEventListener('abort', onScopeAbort);
    clearDrainTimer();
  };

  const control: AttemptRetentionControl = {
    get foregroundAborted() { return clientSignal.aborted; },
    arm,
    disarm,
  };

  return {
    signal: attemptController.signal,
    control,
    get retained() { return retained; },
    abort: abortAttempt,
    dispose,
  };
};

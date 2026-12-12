import type { Result } from '@floway-dev/pipeline';
import {
  sseCommentFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type { OperationStreamError } from '@floway-dev/upstream';

export const DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS = 15_000;
export const COMMENT_KEEP_ALIVE_FRAME: SseWritableFrame = sseCommentFrame('keepalive');

export type StreamStepOrKeepAlive<TEvent, TError = OperationStreamError> =
  | { readonly kind: 'step'; readonly step: IteratorResult<Result<TEvent, TError>> }
  | { readonly kind: 'keepalive' }
  | { readonly kind: 'aborted' };

export interface StreamKeepAliveWaiter<TEvent, TError = OperationStreamError> {
  wait(pending: Promise<IteratorResult<Result<TEvent, TError>>>): Promise<StreamStepOrKeepAlive<TEvent, TError>>;
  dispose(): void;
}

// Reuses one `AbortSignal` listener and one rolling `setTimeout` across an
// entire stream lifetime so high-frequency SSE chunks avoid per-event timer
// and EventTarget churn while preserving exact idle keep-alive intervals.
export const createStreamKeepAliveWaiter = <TEvent, TError = OperationStreamError>(
  signal: AbortSignal,
  intervalMs = DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
): StreamKeepAliveWaiter<TEvent, TError> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastActivityAt = Date.now();
  let disposed = false;

  let activeResolve: ((value: StreamStepOrKeepAlive<TEvent, TError>) => void) | null = null;
  let activeReject: ((error: unknown) => void) | null = null;

  let attachedPending: Promise<IteratorResult<Result<TEvent, TError>>> | null = null;
  let bufferedOutcome:
    | { readonly ok: true; readonly step: IteratorResult<Result<TEvent, TError>> }
    | { readonly ok: false; readonly error: unknown }
    | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const resolveActive = (value: StreamStepOrKeepAlive<TEvent, TError>): void => {
    const resolve = activeResolve;
    activeResolve = null;
    activeReject = null;
    resolve?.(value);
  };

  const rejectActive = (error: unknown): void => {
    const reject = activeReject;
    activeResolve = null;
    activeReject = null;
    reject?.(error);
  };

  const onTimer = (): void => {
    timer = null;
    if (disposed || signal.aborted) return;
    if (activeResolve === null) return;
    const remaining = lastActivityAt + intervalMs - Date.now();
    if (remaining > 0) {
      timer = setTimeout(onTimer, remaining);
      return;
    }
    resolveActive({ kind: 'keepalive' });
  };

  const onAbort = (): void => {
    clearTimer();
    resolveActive({ kind: 'aborted' });
  };

  if (!signal.aborted) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  return {
    wait: pending => {
      if (signal.aborted) {
        clearTimer();
        return Promise.resolve({ kind: 'aborted' });
      }

      if (attachedPending === pending && bufferedOutcome !== null) {
        const outcome = bufferedOutcome;
        attachedPending = null;
        bufferedOutcome = null;
        lastActivityAt = Date.now();
        if (outcome.ok) return Promise.resolve({ kind: 'step', step: outcome.step });
        return Promise.reject(outcome.error);
      }

      lastActivityAt = Date.now();
      timer ??= setTimeout(onTimer, intervalMs);

      return new Promise((resolve, reject) => {
        activeResolve = resolve;
        activeReject = reject;

        if (attachedPending !== pending) {
          attachedPending = pending;
          bufferedOutcome = null;
          pending.then(
            step => {
              if (attachedPending !== pending) return;
              if (activeResolve !== null) {
                attachedPending = null;
                lastActivityAt = Date.now();
                resolveActive({ kind: 'step', step });
              } else {
                bufferedOutcome = { ok: true, step };
              }
            },
            error => {
              if (attachedPending !== pending) return;
              if (activeReject !== null) {
                attachedPending = null;
                lastActivityAt = Date.now();
                rejectActive(error);
              } else {
                bufferedOutcome = { ok: false, error };
              }
            },
          );
        }
      });
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearTimer();
      signal.removeEventListener('abort', onAbort);
      attachedPending = null;
      bufferedOutcome = null;
      activeResolve = null;
      activeReject = null;
    },
  };
};

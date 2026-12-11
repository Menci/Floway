import type { Result } from '@floway-dev/pipeline';
import type { OperationStreamError } from '@floway-dev/upstream';

export const DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS = 15_000;

export type StreamStepOrKeepAlive<TEvent, TError = OperationStreamError> =
  | { readonly kind: 'step'; readonly step: IteratorResult<Result<TEvent, TError>> }
  | { readonly kind: 'keepalive' }
  | { readonly kind: 'aborted' };

export const waitForStreamStepOrKeepAlive = <TEvent, TError = OperationStreamError>(
  pending: Promise<IteratorResult<Result<TEvent, TError>>>,
  signal: AbortSignal,
  intervalMs = DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
): Promise<StreamStepOrKeepAlive<TEvent, TError>> => new Promise((resolve, reject) => {
  if (signal.aborted) {
    resolve({ kind: 'aborted' });
    return;
  }

  let settled = false;

  const cleanup = (): void => {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  };

  const onAbort = (): void => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve({ kind: 'aborted' });
  };

  signal.addEventListener('abort', onAbort, { once: true });

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve({ kind: 'keepalive' });
  }, intervalMs);

  pending.then(
    step => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ kind: 'step', step });
    },
    error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    },
  );
});

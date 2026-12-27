// Reshape an already-aborted signal into a throwable Error. A structured
// Error reason rethrows as-is so its stack/cause survive; a primitive or
// absent reason becomes a DOMException('AbortError').
export const signalAbortReason = (signal: AbortSignal): Error => {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException(String(reason ?? 'aborted'), 'AbortError');
};

// Runs one step that knows nothing of `signal`. An abort calls `teardown` and
// rejects at once: what the step waits for may never settle, and not every
// runtime fails a pending write when its stream is torn down.
export const runAbortable = async <T>(
  signal: AbortSignal | undefined,
  teardown: (reason: Error) => Promise<void>,
  step: () => Promise<T>,
): Promise<T> => {
  if (signal === undefined) return await step();
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => {
    const reason = signalAbortReason(signal);
    void teardown(reason).catch(() => {});
    reject(reason);
  };
  if (signal.aborted) {
    onAbort();
    return await aborted;
  }
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([aborted, step()]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
};

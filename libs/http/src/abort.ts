// Reshape an already-aborted signal into a throwable Error. A structured
// Error reason rethrows as-is so its stack/cause survive; a primitive or
// absent reason becomes a DOMException('AbortError').
export const signalAbortReason = (signal: AbortSignal): Error => {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException(String(reason ?? 'aborted'), 'AbortError');
};

// Runs one step on a transport that knows nothing of `signal`: an abort tears
// the transport down, which ends the pending read or write, and the step
// rejects with the abort rather than with what the teardown made of it.
export const runAbortable = async <T>(
  signal: AbortSignal | undefined,
  teardown: (reason: Error) => Promise<void>,
  step: () => Promise<T>,
): Promise<T> => {
  if (signal === undefined) return await step();
  if (signal.aborted) throw signalAbortReason(signal);
  const onAbort = (): void => { void teardown(signalAbortReason(signal)).catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const value = await step();
    if (signal.aborted) throw signalAbortReason(signal);
    return value;
  } catch (error) {
    throw signal.aborted ? signalAbortReason(signal) : error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
};

// Errors that escape pipeline execution and need a structured envelope for the
// API debug response. The target_api lane is typed as a free string here so
// the package stays decoupled from gateway protocol unions — the gateway
// always passes the narrowed value it owns.
export interface InternalDebugError {
  type: 'internal_error';
  name: string;
  message: string;
  stack?: string;
  cause?: unknown;
  target_api?: string;
}

export const internalDebugErrorFields = ({ name, stack, cause, target_api }: InternalDebugError): Pick<InternalDebugError, 'name' | 'stack' | 'cause' | 'target_api'> => ({
  name,
  ...(stack === undefined ? {} : { stack }),
  cause,
  ...(target_api === undefined ? {} : { target_api }),
});

export const safeErrorMessage = (value: unknown): string => {
  if (typeof value === 'string') return value;
  try {
    if (value instanceof Error) return value.message;
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return '[unprintable]';
    }
  }
};

const serializeCause = (cause: unknown, seen = new Set<unknown>()): unknown => {
  if (!(cause instanceof Error)) return cause;
  if (seen.has(cause)) return '[Circular]';
  seen.add(cause);

  return {
    name: cause.name,
    message: cause.message,
    stack: cause.stack,
    cause: serializeCause(cause.cause, seen),
  };
};

export const toInternalDebugError = (error: unknown, targetApi?: string): InternalDebugError => {
  const known = error instanceof Error ? error : new Error(safeErrorMessage(error));
  const seen = new Set<unknown>([known]);

  return {
    type: 'internal_error',
    name: known.name,
    message: known.message,
    ...(known.stack === undefined ? {} : { stack: known.stack }),
    cause: serializeCause(known.cause, seen),
    ...(targetApi ? { target_api: targetApi } : {}),
  };
};

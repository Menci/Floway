import type { OpenAIErrorBodyEx } from '@floway-dev/protocols/common';

// Structured debug envelope serialized at gateway HTTP and WebSocket edges when
// a stage or stream panics.
export interface InternalDebugError {
  type: 'internal_error';
  name: string;
  message: string;
  stack?: string;
  cause?: unknown;
}

export const internalDebugErrorFields = ({ name, stack, cause }: InternalDebugError): Pick<InternalDebugError, 'name' | 'stack' | 'cause'> => ({
  name,
  ...(stack === undefined ? {} : { stack }),
  cause,
});

const serializeCause = (cause: unknown): unknown => {
  if (!(cause instanceof Error)) return cause;

  return {
    name: cause.name,
    message: cause.message,
    stack: cause.stack,
    cause: serializeCause(cause.cause),
  };
};

export const toInternalDebugError = (error: unknown): InternalDebugError => {
  const known = error instanceof Error ? error : new Error(String(error));

  return {
    type: 'internal_error',
    name: known.name,
    message: known.message,
    ...(known.stack === undefined ? {} : { stack: known.stack }),
    cause: serializeCause(known.cause),
  };
};

export const openaiInternalErrorPayload = (error: unknown): OpenAIErrorBodyEx => {
  const debug = toInternalDebugError(error);
  return {
    error: {
      type: debug.type,
      message: debug.message,
      provider_specific_fields: internalDebugErrorFields(debug),
    },
  };
};

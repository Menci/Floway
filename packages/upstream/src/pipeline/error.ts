import type {
  HttpResponseHead,
  HttpTransportFailure,
} from '../http/types.ts';
import {
  carryResources,
  err,
  isResource,
  ok,
  type Err,
  type HttpHeaders,
  type Ok,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';

// Successful protocol operation result paired with its HTTP response head.
export interface OperationOk<TValue = unknown> {
  readonly head: HttpResponseHead;
  readonly value: TValue;
}

// Top-level Space value constructor for successful operation responses,
// attaching linear resource custody when `value` is itself a `Resource`
// (such as a `Stream`).
export const operationOk = <TValue>(
  head: HttpResponseHead,
  value: TValue,
): Ok<OperationOk<TValue>> => {
  const wrapped = ok({ head, value });
  return isResource(value) ? carryResources(wrapped, value) : wrapped;
};

// Minimal 4-arm semantic error union (`protocol | raw | transport | aborted`).
// `protocol` and `raw` always carry the HTTP response head; `transport` carries
// `head` on post-head body-read failures and omits `head` on pre-head dial
// failures.
export type OperationError<TProtocolError = unknown> =
  | { readonly kind: 'protocol'; readonly head: HttpResponseHead; readonly error: TProtocolError }
  | { readonly kind: 'raw'; readonly head: HttpResponseHead; readonly body: BufferedHttpBody }
  | { readonly kind: 'transport'; readonly head?: HttpResponseHead; readonly error: Error }
  | { readonly kind: 'aborted'; readonly reason?: unknown };

export const abortedOperationError = (
  signal?: AbortSignal,
  fallbackReason?: unknown,
): Extract<OperationError<never>, { readonly kind: 'aborted' }> => {
  const reason = signal?.aborted ? signal.reason : fallbackReason;
  return reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason };
};

export const operationErrorFromTransportFailure = (
  failure: HttpTransportFailure,
  head?: HttpResponseHead,
): Extract<OperationError<never>, { readonly kind: 'transport' | 'aborted' }> => {
  if (failure.kind === 'aborted') {
    return failure.reason === undefined
      ? { kind: 'aborted' }
      : { kind: 'aborted', reason: failure.reason };
  }
  return head === undefined
    ? { kind: 'transport', error: failure.error }
    : { kind: 'transport', head, error: failure.error };
};

// Pipeline-boundary short-circuit envelope carrying the `response` Space key.
// Pipeline modules construct and consume this shape; non-pipeline domain,
// OAuth, and credential helpers return plain domain values or errors mapped
// here at the owning stage boundary.
export interface OperationErrorResponse<TProtocolError = unknown> {
  readonly response: Err<OperationError<TProtocolError>>;
}

export const protocolErrorResponse = <TProtocolError>(
  status: number,
  error: TProtocolError,
  headers: HttpHeaders = [],
): OperationErrorResponse<TProtocolError> => ({
  response: err({ kind: 'protocol', head: { status, headers }, error }),
});

export const rawErrorResponse = (
  head: HttpResponseHead,
  body: BufferedHttpBody,
): OperationErrorResponse<never> => ({
  response: err({ kind: 'raw', head, body }),
});

export const transportErrorResponse = (
  error: Error,
  head?: HttpResponseHead,
): OperationErrorResponse<never> => ({
  response: err(head === undefined ? { kind: 'transport', error } : { kind: 'transport', head, error }),
});

export const abortedErrorResponse = (
  signal?: AbortSignal,
  fallbackReason?: unknown,
): OperationErrorResponse<never> => ({
  response: err(abortedOperationError(signal, fallbackReason)),
});

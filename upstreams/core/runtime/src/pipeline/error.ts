import {
  abortedHttpTransportFailure,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../http/types.ts';
import {
  carryResources,
  err,
  isResource,
  ok,
  type Err,
  type HttpHeaders,
  type Ok,
  type Result,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';

// Successful protocol operation result paired with its HTTP response head.
export interface OperationOk<TValue = unknown> {
  readonly head: HttpResponseHead;
  readonly body: TValue;
}

// Top-level Space value constructor for successful operation responses,
// attaching linear resource custody when `body` is itself a `Resource`
// (such as a `Stream`).
export const operationOk = <TValue>(
  head: HttpResponseHead,
  body: TValue,
): Ok<OperationOk<TValue>> => {
  const wrapped = ok({ head, body });
  return isResource(body) ? carryResources(wrapped, body) : wrapped;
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

export const isUnauthorizedOperationResponse = <TProtocolError>(
  res: Result<unknown, OperationError<TProtocolError>>,
): res is Err<OperationError<TProtocolError>> => (
  !res.ok
  && (res.error.kind === 'protocol' || res.error.kind === 'raw')
  && res.error.head.status === 401
);

export const operationResponseHead = (
  res: Result<OperationOk<unknown>, OperationError<unknown>>,
): HttpResponseHead | null => {
  if (res.ok) return res.value.head;
  return res.error.kind === 'protocol' || res.error.kind === 'raw'
    ? res.error.head
    : null;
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

export const protocolError = <TProtocolError>(
  status: number,
  error: TProtocolError,
  headers: HttpHeaders = [],
): Err<OperationError<TProtocolError>> => err({
  kind: 'protocol',
  head: { status, headers },
  error,
});

export const rawError = (
  head: HttpResponseHead,
  body: BufferedHttpBody,
): Err<OperationError<never>> => err({
  kind: 'raw',
  head,
  body,
});

export const transportError = (
  error: Error,
  head?: HttpResponseHead,
): Err<OperationError<never>> => err(
  head === undefined ? { kind: 'transport', error } : { kind: 'transport', head, error },
);

export const abortedError = (
  signal?: AbortSignal,
  fallbackReason?: unknown,
): Err<OperationError<never>> => err(abortedHttpTransportFailure(signal, fallbackReason));

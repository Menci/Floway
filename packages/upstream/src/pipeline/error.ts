import {
  abortedHttpTransportFailure,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../http/types.ts';
import {
  err,
  ok,
  type Err,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';

// Minimal 4-arm semantic error union (`protocol | raw | transport | aborted`).
// Variants carry error payloads only; HTTP status and headers reside on
// `'outbound.http.head'` as the single source of truth.
export type OperationError<TProtocolError = unknown> =
  | { readonly kind: 'protocol'; readonly error: TProtocolError }
  | { readonly kind: 'raw'; readonly body: BufferedHttpBody }
  | { readonly kind: 'transport'; readonly error: Error }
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
): Extract<OperationError<never>, { readonly kind: 'transport' | 'aborted' }> =>
  failure.kind === 'aborted'
    ? (failure.reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason: failure.reason })
    : { kind: 'transport', error: failure.error };

// Pipeline-boundary short-circuit envelope carrying dotted Space keys.
// Pipeline modules construct and consume this shape; non-pipeline domain,
// OAuth, and credential helpers return plain domain values or errors mapped
// here at the owning stage boundary.
export interface OperationErrorResponse<TProtocolError = unknown> {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly response: Err<OperationError<TProtocolError>>;
}

export const protocolErrorResponse = <TProtocolError>(
  status: number,
  error: TProtocolError,
  headers: HttpHeaders = [],
): OperationErrorResponse<TProtocolError> => ({
  'outbound.http.head': ok({ status, headers }),
  response: err({ kind: 'protocol', error }),
});

export const rawErrorResponse = (
  head: HttpResponseHead,
  body: BufferedHttpBody,
): OperationErrorResponse<never> => ({
  'outbound.http.head': ok(head),
  response: err({ kind: 'raw', body }),
});

export const transportErrorResponse = (
  error: Error,
): OperationErrorResponse<never> => ({
  'outbound.http.head': err({ kind: 'transport', error }),
  response: err({ kind: 'transport', error }),
});

export const abortedErrorResponse = (
  signal?: AbortSignal,
  fallbackReason?: unknown,
): OperationErrorResponse<never> => ({
  'outbound.http.head': err(abortedHttpTransportFailure(signal, fallbackReason)),
  response: err(abortedOperationError(signal, fallbackReason)),
});

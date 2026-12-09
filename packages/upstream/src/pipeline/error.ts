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

// Pure 4-arm operation error payload. HTTP status and headers live on
// `'outbound.http.head'` as the single source of truth, and
// `'outbound.http.dialStartedAt'` marks dialed upstream attempts.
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
// Construct and consume this shape inside pipeline modules; non-pipeline
// domain, OAuth, and credential helpers return plain domain values or errors
// that pipeline stages map here.
export interface OperationErrorResponse<TProtocolError = unknown> {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly 'outbound.http.dialStartedAt'?: number;
  readonly response: Err<OperationError<TProtocolError>>;
}

export const protocolErrorResponse = <TProtocolError>(
  status: number,
  error: TProtocolError,
  headers: HttpHeaders = [],
  dialStartedAt?: number,
): OperationErrorResponse<TProtocolError> => ({
  'outbound.http.head': ok({ status, headers }),
  ...(dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': dialStartedAt }),
  response: err({ kind: 'protocol', error }),
});

export const rawErrorResponse = (
  head: HttpResponseHead,
  body: BufferedHttpBody,
  dialStartedAt?: number,
): OperationErrorResponse<never> => ({
  'outbound.http.head': ok(head),
  ...(dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': dialStartedAt }),
  response: err({ kind: 'raw', body }),
});

export const transportErrorResponse = (
  error: Error,
  dialStartedAt?: number,
): OperationErrorResponse<never> => ({
  'outbound.http.head': err({ kind: 'transport', error }),
  ...(dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': dialStartedAt }),
  response: err({ kind: 'transport', error }),
});

export const abortedErrorResponse = (
  signal?: AbortSignal,
  fallbackReason?: unknown,
  dialStartedAt?: number,
): OperationErrorResponse<never> => ({
  'outbound.http.head': err(abortedHttpTransportFailure(signal, fallbackReason)),
  ...(dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': dialStartedAt }),
  response: err(abortedOperationError(signal, fallbackReason)),
});

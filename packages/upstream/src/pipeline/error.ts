import type {
  HttpResponseHead,
  HttpTransportFailure,
} from '../http/types.ts';
import type { Result } from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';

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

export interface OperationErrorResponse<TProtocolError = unknown> {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly 'outbound.http.dialStartedAt'?: number;
  readonly response: Result<never, OperationError<TProtocolError>>;
}

import type { HttpHeaders } from './headers.ts';
import type { ManagedStream, Result } from '@floway-dev/pipeline';

export interface HttpStreamError {
  readonly kind: 'transport';
  readonly cause: unknown;
  readonly message: string;
}

type HttpResponseBody = Uint8Array | ManagedStream<Uint8Array, HttpStreamError> | null;

export interface HttpResponseFact<Body extends HttpResponseBody = HttpResponseBody> {
  readonly status: number;
  readonly headers: HttpHeaders;
  readonly body: Body;
  readonly startedAt: number;
}

export type HttpTransportResult = Result<
  HttpResponseFact<ManagedStream<Uint8Array, HttpStreamError> | null>,
  HttpStreamError
>;

import type { HttpResponseHead, HttpTransportFailure } from '../http/types.ts';
import type { Stream } from '@floway-dev/pipeline';

export type AbortedFailure = Extract<HttpTransportFailure, { readonly kind: 'aborted' }>;

export interface OutboundHttpResponse {
  readonly head: HttpResponseHead;
  readonly body: Stream<Uint8Array, HttpTransportFailure> | null;
}

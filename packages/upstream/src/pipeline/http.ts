import type { HttpResponseHead, HttpTransportFailure } from '../http/types.ts';
import { carryResources, type Stream } from '@floway-dev/pipeline';
import type { BufferedHttpBody, SseReadableFrame } from '@floway-dev/protocols/common';

// Pipeline-layer HTTP response bodies carrying linear `Stream` handles,
// scoped under `pipeline/` alongside the stage contracts that open them.
export type HttpResponseBody<TFrame = SseReadableFrame> =
  | { readonly kind: 'sse'; readonly stream: Stream<TFrame, HttpTransportFailure> }
  | BufferedHttpBody;

export const sseHttpBody = <TFrame = SseReadableFrame>(
  stream: Stream<TFrame, HttpTransportFailure>,
): Extract<HttpResponseBody<TFrame>, { readonly kind: 'sse' }> =>
  carryResources({ kind: 'sse' as const, stream }, stream);

export interface OutboundHttpRawResponse {
  readonly head: HttpResponseHead;
  readonly body: Stream<Uint8Array, HttpTransportFailure> | null;
}

export const outboundHttpRawResponse = (
  head: HttpResponseHead,
  body: Stream<Uint8Array, HttpTransportFailure> | null,
): OutboundHttpRawResponse => (body === null ? { head, body } : carryResources({ head, body }, body));

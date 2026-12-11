import type { HttpResponseHead, HttpTransportFailure } from '../http/types.ts';
import type { Stream } from '@floway-dev/pipeline';
import type { BufferedHttpBody, SseReadableFrame } from '@floway-dev/protocols/common';

export type AbortedFailure = Extract<HttpTransportFailure, { readonly kind: 'aborted' }>;

// Pipeline-layer HTTP response bodies carrying linear `Stream` handles,
// parameterized by both frame type and stream error type so inbound and
// outbound contracts express their exact stream failure invariants.
export type HttpResponseBody<
  TFrame = SseReadableFrame,
  TError = HttpTransportFailure,
> =
  | { readonly kind: 'sse'; readonly stream: Stream<TFrame, TError> }
  | BufferedHttpBody;

export const sseHttpBody = <TFrame = SseReadableFrame, TError = HttpTransportFailure>(
  stream: Stream<TFrame, TError>,
): Extract<HttpResponseBody<TFrame, TError>, { readonly kind: 'sse' }> => ({
  kind: 'sse',
  stream,
});

export interface OutboundHttpRawResponse {
  readonly head: HttpResponseHead;
  readonly body: Stream<Uint8Array, HttpTransportFailure> | null;
}

// Single-sum HTTP framing outcome emitted by `read-http-response` and consumed
// by `decode-protocol-response`:
// - `ok`: 2xx response head paired with an SSE or buffered body;
// - `error-body`: non-2xx response head paired strictly with a buffered body;
// - `body-error`: response head arrived, followed by a body-read failure.
export type OutboundHttpFramedResponse =
  | {
    readonly kind: 'ok';
    readonly head: HttpResponseHead;
    readonly body: HttpResponseBody<SseReadableFrame, HttpTransportFailure>;
  }
  | {
    readonly kind: 'error-body';
    readonly head: HttpResponseHead;
    readonly body: BufferedHttpBody;
  }
  | {
    readonly kind: 'body-error';
    readonly head: HttpResponseHead;
    readonly error: HttpTransportFailure;
  };

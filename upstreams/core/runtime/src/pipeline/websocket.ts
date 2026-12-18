import type { HttpResponseHead, HttpTransportFailure } from '../http/types.ts';
import type { HttpHeaders, Stream } from '@floway-dev/pipeline';
import type { BufferedHttpBody, HttpRequestBody } from '@floway-dev/protocols/common';

export interface OutboundWebSocketRequest {
  readonly url: string;
  readonly headers: HttpHeaders;
  readonly message: HttpRequestBody;
}

// Structured outbound WebSocket turn outcome emitted by `send-websocket` and
// consumed by protocol WebSocket decoders:
// - `ok`: live turn carrying upgrade response headers (first turn only) and
//   the raw text-frame stream directly without SSE framing round-trips;
// - `error-body`: 401/429 upgrade rejection, pre-stream `{ type: "error" }`
//   frame, or pre-send message-size limit rejection as a buffered body.
export type OutboundWebSocketResponse =
  | {
    readonly kind: 'ok';
    readonly head: HttpResponseHead;
    readonly messages: Stream<string, HttpTransportFailure>;
  }
  | {
    readonly kind: 'error-body';
    readonly head: HttpResponseHead;
    readonly body: BufferedHttpBody;
  };

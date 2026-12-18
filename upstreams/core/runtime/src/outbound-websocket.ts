import type { ProtocolOp } from './pipeline/ops.ts';
import type { WebSocketClientConnection } from '@floway-dev/http';
import type { HttpHeaders } from '@floway-dev/pipeline';
import type { UpstreamSnapshot } from '@floway-dev/upstream-shared';

export interface OutboundWebSocketHandle {
  readonly connection: WebSocketClientConnection;
  readonly reused: boolean;
  /** Idempotent, non-rejecting teardown for this connection generation. */
  readonly discard: (reason?: unknown) => Promise<void>;
}

export interface OutboundWebSocketAcquireInput {
  readonly upstream: UpstreamSnapshot;
  readonly op: ProtocolOp;
  readonly connectionKey: string;
  readonly url: string;
  readonly headers: HttpHeaders;
  readonly signal: AbortSignal;
}

// Protocol-agnostic outbound WebSocket connection-slot service exposed on
// `UpstreamServices.ws`. Absent on HTTP ingress and `subRequestServices()`,
// keeping outbound WebSocket reuse scoped strictly to live inbound WebSocket
// sessions while each protocol owns its own opaque per-connection `state`.
export interface UpstreamWebSocketService {
  readonly peekState: (connectionKey: string) => unknown;
  readonly activeGeneration: (connectionKey: string) => number | null;
  readonly isHttpFallbackCoolingDown: (connectionKey: string) => boolean;
  readonly markHttpFallbackCooldown: (connectionKey: string, durationMs: number) => void;
  readonly acquire: (input: OutboundWebSocketAcquireInput) => Promise<OutboundWebSocketHandle>;
  readonly setState: (generation: number, state: object) => void;
  readonly clearState: (connectionKey: string) => void;
  /** Idempotent, non-rejecting teardown when `connectionKey` owns the active slot. */
  readonly discardActive: (connectionKey: string, reason?: unknown) => Promise<void>;
}

// Signals that a reused outbound WebSocket died before producing the first
// protocol response event (e.g. idle server close or TCP reset), prompting
// callers to open a fresh WebSocket before falling back to HTTP.
export class WebSocketStaleConnectionError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'WebSocketStaleConnectionError';
  }
}

// Signals that a serialized WebSocket frame exceeds the server-advertised
// message size cap before transmission, letting session stages fall back to
// HTTP without closing the healthy outbound socket.
export class WebSocketMessageTooLargeError extends Error {
  readonly bodyByteLength: number;
  readonly maxMessageBytes: number;

  constructor(bodyByteLength: number, maxMessageBytes: number) {
    super(`WebSocket request payload (${bodyByteLength} bytes) exceeds server limit (${maxMessageBytes} bytes).`);
    this.name = 'WebSocketMessageTooLargeError';
    this.bodyByteLength = bodyByteLength;
    this.maxMessageBytes = maxMessageBytes;
  }
}

export const toWebSocketUrl = (httpOrWsUrl: string): string => {
  const parsed = new URL(httpOrWsUrl);
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
    return parsed.href;
  }
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:';
    return parsed.href;
  }
  if (parsed.protocol === 'wss:' || parsed.protocol === 'ws:') {
    return parsed.href;
  }
  throw new Error(`Cannot convert URL with protocol "${parsed.protocol}" to WebSocket URL`);
};

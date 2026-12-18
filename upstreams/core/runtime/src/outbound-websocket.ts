import type { WebSocketClientConnection } from '@floway-dev/http';
import type { HttpHeaders } from '@floway-dev/pipeline';
import type { UpstreamSnapshot } from '@floway-dev/upstream-shared';

// Connection-local L1 cache entry stored on the active outbound WebSocket slot.
// Tracks both `store: false` and `store: true` turns on the live connection so
// consecutive turns reuse the upstream connection cache with zero DB RTT.
export interface OutboundWebSocketConnectionLocalRecord {
  readonly scopeKey: string;
  readonly upstreamModelId: string;
  readonly requestPropsHash: string;
  readonly prefixHash: string;
  readonly responseId: string;
  readonly durable: boolean;
}

export interface OutboundWebSocketHandle {
  readonly connection: WebSocketClientConnection;
  readonly connectionKey: string;
  readonly generation: number;
  readonly reused: boolean;
  readonly markTurnActive: () => void;
  readonly discard: (reason?: unknown) => Promise<void>;
}

export interface OutboundWebSocketAcquireInput {
  readonly upstream: UpstreamSnapshot;
  readonly connectionKey: string;
  readonly url: string;
  readonly headers: HttpHeaders;
  readonly subprotocols?: readonly string[];
  readonly signal: AbortSignal;
}

// Inbound WebSocket-scoped outbound WebSocket service exposed on `UpstreamServices.ws`.
// Absent on HTTP ingress and `subRequestServices()`, keeping outbound WebSocket
// reuse scoped strictly to live inbound WebSocket sessions.
export interface UpstreamWebSocketService {
  readonly peekLocalRecord: (connectionKey: string) => {
    readonly generation: number;
    readonly record: OutboundWebSocketConnectionLocalRecord;
  } | null;
  readonly activeGeneration: (connectionKey: string) => number | null;
  readonly isHttpFallbackCoolingDown: (connectionKey: string) => boolean;
  readonly markHttpFallbackCooldown: (connectionKey: string, durationMs: number) => void;
  readonly acquire: (input: OutboundWebSocketAcquireInput) => Promise<OutboundWebSocketHandle>;
  readonly setLocalRecord: (generation: number, record: OutboundWebSocketConnectionLocalRecord | null) => void;
  readonly clearLocalRecord: (connectionKey: string) => void;
  readonly discardActive: (connectionKey?: string, reason?: unknown) => Promise<void>;
}

// Signals a non-401, non-429 HTTP rejection during the WebSocket upgrade
// handshake so callers distinguish unsupported/unavailable WebSocket endpoints
// from in-socket protocol errors and trigger HTTP fallback + cooldown.
export class WebSocketHandshakeRejectedError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array;

  constructor(init: {
    readonly status: number;
    readonly statusText: string;
    readonly headers: HttpHeaders;
    readonly body: Uint8Array;
    readonly cause?: unknown;
  }) {
    super(
      `WebSocket upgrade rejected with HTTP ${init.status}${init.statusText ? ` ${init.statusText}` : ''}`,
      init.cause === undefined ? undefined : { cause: init.cause },
    );
    this.name = 'WebSocketHandshakeRejectedError';
    this.status = init.status;
    this.statusText = init.statusText;
    this.headers = init.headers;
    this.body = init.body;
  }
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

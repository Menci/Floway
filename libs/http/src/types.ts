// Portable runtime-fetch and HTTP/1.1-over-stream request contracts.

/**
 * A duplex byte transport. Both halves are owned by the caller; the
 * primitives in this package borrow them through getReader/getWriter and
 * release the locks on every teardown path.
 */
export interface DuplexStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface ReplayableBody {
  readonly contentLength: number;
  open(): ReadableStream<Uint8Array>;
}

// Callers thread cancellation as `AbortSignal | undefined`, so the slot admits
// an explicit `undefined`; `toRequestInit` drops it before a runtime `fetch`,
// whose own `RequestInit` does not.
export type FetchInit = Omit<RequestInit, 'body' | 'signal'> & {
  body?: BodyInit | ReplayableBody | null;
  signal?: AbortSignal | null | undefined;
};

export type Fetcher = (url: string, init: FetchInit) => Promise<Response>;

/** Runtime codecs supplementing the portable gzip/deflate response decoders. */
export type HttpContentDecoders = ReadonlyMap<string, () => ReadableWritablePair<Uint8Array, Uint8Array>>;

/**
 * Request header block in wire order. A name may repeat, because a repeated
 * name is the only way to send several values whose combined form would be a
 * different field value — and because the caller, not this layer, owns the
 * choice between one field line and a comma-combined one.
 * https://www.rfc-editor.org/rfc/rfc9110.html#section-5.3
 */
export type HttpHeaderLines = readonly (readonly [name: string, value: string])[];

/**
 * HTTP/1.1 request shape, transport-agnostic. The caller has already
 * dialed and (if needed) TLS-wrapped the stream — this package only
 * serializes the request and parses the response.
 *
 * `headers` MUST include `Host` (we do NOT synthesize one from the
 * transport; this package has no knowledge of the dial target).
 *
 * Caller-supplied `Content-Length`, `Transfer-Encoding`, and
 * `Connection` are stripped: the body's measured or declared length is
 * the source of truth, and this layer is one-shot per duplex (it always
 * emits `Connection: close`) so a `keep-alive` would mislead the server
 * into reusing a transport we plan to tear down.
 */
export interface HttpRequest {
  method: string;
  /** Path + query string, e.g. `/v1/messages?stream=true`. */
  path: string;
  headers: HttpHeaderLines;
  /** Optional bytes or a fresh-stream factory with an exact content length. */
  body?: Uint8Array | ReplayableBody;
}

/**
 * Wire-faithful parse of an HTTP/1.1 response head + framed body. This is
 * the raw shape returned by `parseHttpResponse`. The Web `Response`
 * constructor refuses status codes outside 200..599 and refuses a non-null
 * body for 204/304 — both legal on the wire — so the parser hands back
 * this struct and lets the caller decide how to bridge to a Response (or
 * not). Use `toWebResponse` for the standard bridge.
 */
export interface RawHttpResponse {
  /** 3-digit HTTP status code, exactly as parsed from the status-line. */
  status: number;
  /**
   * The reason-phrase that followed the status code, with no leading or
   * trailing whitespace. Empty when the upstream sent an RFC 7230 erratum
   * 4087 empty reason.
   */
  statusText: string;
  headers: Headers;
  /**
   * Every response field line in wire order, including the repetitions a
   * `Headers` merges away. `headers` stays the bridge to a Web `Response`;
   * this is the view a caller reads when a repeated name has to survive.
   * The `Transfer-Encoding` line is absent from both once this layer has
   * decoded the coding it named.
   */
  headerLines: HttpHeaderLines;
  body: ReadableStream<Uint8Array>;
}

export type WebSocketMessage =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary'; readonly bytes: Uint8Array };

export interface WebSocketCloseInfo {
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
}

export interface WebSocketSendOptions {
  readonly signal?: AbortSignal | undefined;
}

export interface WebSocketClientConnection {
  /** Handshake 101 response headers (wire order on stream-backed transports; Fetch Headers entries on native runtime upgrades). */
  readonly responseHeaders: HttpHeaderLines;
  /**
   * Incoming reassembled WebSocket messages. Closes cleanly on peer/local close,
   * frame-boundary EOF, or unclean native `close` events (check `closeInfo`/`closed`
   * for `wasClean`/`code`); errors on protocol/framing errors, mid-frame EOF,
   * transport read errors, native `error` events, or `abort()`.
   */
  readonly readable: ReadableStream<WebSocketMessage>;
  /**
   * Send one text message. Strings and streaming UTF-8 byte sources are sent
   * as RFC 6455 fragmented text frames on stream-backed transports so large
   * payloads never materialize into one contiguous buffer.
   */
  sendText(
    payload: string | ReplayableBody | ReadableStream<Uint8Array>,
    options?: WebSocketSendOptions,
  ): Promise<void>;
  sendBinary(payload: Uint8Array, options?: WebSocketSendOptions): Promise<void>;
  readonly isOpen: boolean;
  readonly closeInfo: WebSocketCloseInfo | null;
  /** Resolves once the connection closes (never rejects). */
  readonly closed: Promise<WebSocketCloseInfo>;
  /** Send a close frame and tear down the underlying transport (never rejects). */
  close(code?: number, reason?: string): Promise<void>;
  /** Immediately abort the connection without waiting for a graceful close (never rejects). */
  abort(reason?: unknown): Promise<void>;
}

export interface WebSocketConnectInit {
  readonly headers?: HttpHeaderLines;
  readonly subprotocols?: readonly string[];
  readonly signal?: AbortSignal | undefined;
}

// Structural subset of Web / Cloudflare Workers WebSocket so `libs/http`
// stays runtime-independent without importing workerd or DOM types.
export interface NativeWebSocketLike {
  readonly readyState: number;
  send(data: string | ArrayBuffer | ArrayBufferView<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { readonly code: number; readonly reason: string; readonly wasClean: boolean }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: 'close', listener: (event: { readonly code: number; readonly reason: string; readonly wasClean: boolean }) => void): void;
  removeEventListener(type: 'error', listener: (event: unknown) => void): void;
}

export interface WebSocketUpgradeResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly webSocket?: (NativeWebSocketLike & { accept(): void }) | null | undefined;
}

export type WebSocketUpgradeFetcher = (url: string, init: FetchInit) => Promise<WebSocketUpgradeResponse>;

export type WebSocketDialer = (
  url: string,
  init?: WebSocketConnectInit,
) => Promise<WebSocketClientConnection>;

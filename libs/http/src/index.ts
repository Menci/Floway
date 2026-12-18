// @floway-dev/http — HTTP/1.1, userspace TLS, and WebSocket framing over a
// duplex byte stream.
//
// This package speaks HTTP/1.1 against any duplex transport — a raw TCP
// socket, a userspace-TLS-wrapped stream, a CONNECT-tunnelled stream, etc.
// It has no opinion on how the duplex got there; the caller hands one in.
//
// It also ships a userspace TLS adapter for runtimes whose native
// `Socket.startTls()` cannot wrap a stream that has already exchanged
// plain bytes, and for protocols that need full control over TLS record
// framing.
//
// `wsUpgradeAndFrame` extends the same model to RFC 6455: take a duplex,
// negotiate the WebSocket Upgrade, return a frame-level duplex of
// unmasked binary payloads. Lets WebSocket-tunnelled protocols stay
// runtime-agnostic in the same way TCP+TLS protocols already are.
//
// Wire-level HTTP transport package with zero workspace dependencies: handles
// sockets, TLS, framing, and transport errors while higher-level redaction and
// header wrappers (`Secret`, `HttpHeaders`) live in `@floway-dev/pipeline`.

export type {
  DuplexStream,
  Fetcher,
  FetchInit,
  HttpContentDecoders,
  HttpHeaderLines,
  HttpRequest,
  NativeWebSocketLike,
  ReplayableBody,
  WebSocketClientConnection,
  WebSocketCloseInfo,
  WebSocketConnectInit,
  WebSocketDialer,
  WebSocketMessage,
  WebSocketSendOptions,
  WebSocketUpgradeFetcher,
  WebSocketUpgradeResponse,
} from './types.ts';
export { readBoundedBytes } from './bytes.ts';
export { isReplayableBody, readReplayableBody, toRequestInit } from './request-body.ts';
export { directFetcher } from './direct-fetcher.ts';

export { fetchOnStream } from './fetch-on-stream.ts';

export { userspaceTls } from './tls.ts';
export type { TlsStream } from './tls.ts';

export {
  toWebSocketMessage,
  wrapNativeWebSocket,
  wsConnectOnStream,
  wsUpgradeAndFrame,
} from './ws-upgrade.ts';
export type { WsConnectOptions, WsUpgradeOptions } from './ws-upgrade.ts';

export { signalAbortReason } from './abort.ts';

export {
  findHttpBodySourceError,
  HTTP_TRANSPORT_FAILURE,
  HttpBodySourceError,
  HttpProtocolError,
  HttpTransportError,
  isFailoverTransportError,
  WebSocketUpgradeRejectedError,
} from './errors.ts';

export { STATUS_LINE } from './grammar.ts';

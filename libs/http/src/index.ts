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
// `wsUpgradeAndFrame`, `wsConnectOnStream`, and `wsConnectViaFetch` extend the
// same model to RFC 6455: take a duplex (or runtime upgrade fetch), negotiate
// the WebSocket Upgrade, and return either a binary-tunnel duplex for proxy
// transports or a message-level `WebSocketClientConnection`.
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
  WebSocketUpgradeFetcher,
} from './types.ts';
export { isReplayableBody, readReplayableBody, toRequestInit } from './request-body.ts';
export { directFetcher } from './direct-fetcher.ts';

export { fetchOnStream } from './fetch-on-stream.ts';

export { userspaceTls } from './tls.ts';
export type { TlsStream } from './tls.ts';

export { wsConnectOnStream, wsUpgradeAndFrame } from './ws-upgrade.ts';
export { toWebSocketMessage, wsConnectViaFetch } from './ws-fetch.ts';

export { signalAbortReason } from './abort.ts';

export {
  findHttpBodySourceError,
  HTTP_TRANSPORT_FAILURE,
  HttpBodySourceError,
  HttpTransportError,
  isFailoverTransportError,
  WebSocketUpgradeRejectedError,
} from './errors.ts';

export { STATUS_LINE } from './grammar.ts';

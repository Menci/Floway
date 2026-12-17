// @floway-dev/proxy — proxy URI parsing, per-protocol byte-stream dialers,
// and a `runProxiedRequest` orchestrator that composes dial → optional
// TLS upgrade → fetch-on-stream over a caller-supplied `SocketDial`.

export type { ProxyRequestTarget, SocketDial } from './types.ts';

export { parseProxyUri } from '@floway-dev/proxy-shared';

export type { ProxyConfig } from '@floway-dev/proxy-shared';

export { ProxyDialError } from './dial-error.ts';
export { ProxyUriError } from '@floway-dev/proxy-shared';

export {
  runDirectConnectRequest,
  runDirectConnectWebSocket,
  runProxiedRequest,
  runProxiedWebSocket,
} from './dialer.ts';
export type {
  RunDirectConnectRequestOptions,
  RunDirectConnectWebSocketOptions,
  RunProxiedRequestOptions,
  RunProxiedWebSocketOptions,
  WebSocketConnectRequest,
} from './dialer.ts';

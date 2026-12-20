import type { IncomingMessage } from 'node:http';

import { createAdaptorServer, upgradeWebSocket, type ServerType } from '@hono/node-server';
import { WebSocketServer } from 'ws';

import type { initWebSocketUpgradeResolver } from '@floway-dev/gateway-runtime';

// RFC 9110 §7.8 and RFC 9113 §3.2 allow a server that does not accept an
// offered protocol upgrade (such as `Upgrade: h2c` sent by Ktor / Java
// HttpClient or `curl --http2`) to ignore the Upgrade header and reply over
// HTTP/1.1. Node's default `shouldUpgradeCallback` accepts every request
// carrying an `Upgrade` header whenever any `'upgrade'` listener is attached,
// routing non-WebSocket upgrades into `@hono/node-server`'s WebSocket listener
// where they fail with 400. Restricting `'upgrade'` to GET WebSocket
// handshakes (RFC 6455 §4.2.1) keeps non-WebSocket upgrades on the standard
// `'request'` pipeline and guarantees every request reaching
// `@hono/node-server`'s upgrade listener matches its WebSocket check.
// https://www.rfc-editor.org/rfc/rfc9110.html#section-7.8
// https://www.rfc-editor.org/rfc/rfc9113.html#section-3.2
// https://www.rfc-editor.org/rfc/rfc6455.html#section-4.2.1
// https://github.com/nodejs/node/pull/59824
const shouldUpgradeNodeHttpRequest = (request: IncomingMessage): boolean =>
  request.method === 'GET' && request.headers.upgrade?.toLowerCase() === 'websocket';

export const upgradeNodeWebSocket: NonNullable<Parameters<typeof initWebSocketUpgradeResolver>[0]> = (
  c,
  events,
  upgradeHeaders,
) => {
  for (const [name, value] of upgradeHeaders ?? []) {
    c.header(name, value, { append: true });
  }
  return upgradeWebSocket(c, events, { onError: err => console.error('[websocket]', err) });
};

export interface NodeHttpServerOptions {
  readonly fetch: Parameters<typeof createAdaptorServer>[0]['fetch'];
  readonly hostname?: string;
}

export const createNodeHttpServer = (options: NodeHttpServerOptions): ServerType =>
  createAdaptorServer({
    fetch: options.fetch,
    ...(options.hostname !== undefined ? { hostname: options.hostname } : {}),
    serverOptions: {
      shouldUpgradeCallback: shouldUpgradeNodeHttpRequest,
    },
    websocket: { server: new WebSocketServer({ noServer: true }) },
  });

import { resolveFallbackPlan, runTwoPassDial, type FallbackDialConfig } from './fallback.ts';
import { runUpstreamTransport } from './transport-error.ts';
import {
  wsConnectViaFetch,
  type HttpHeaderLines,
  type WebSocketClientConnection,
  type WebSocketConnectInit,
  type WebSocketDialer,
  type WebSocketUpgradeFetcher,
} from '@floway-dev/http';
import { normalizeDialHost } from '@floway-dev/platform';
import type {
  DialOptions,
  ProxyConfig,
  ProxyRequestTarget,
  WebSocketConnectRequest,
} from '@floway-dev/proxy';

interface CreateWebSocketDialerInput extends FallbackDialConfig {
  readonly runProxied: (
    config: ProxyConfig,
    target: ProxyRequestTarget,
    request: WebSocketConnectRequest,
    options: DialOptions,
  ) => Promise<WebSocketClientConnection>;
  readonly runDirectConnect: (
    target: ProxyRequestTarget,
    request: WebSocketConnectRequest,
    options: DialOptions,
  ) => Promise<WebSocketClientConnection>;
  /**
   * Optional runtime fetch supporting `Upgrade: websocket` returning `response.webSocket`
   * (Cloudflare Workers). When omitted (Node.js), `DIRECT_FETCH_ID` delegates to
   * `runDirectConnect`, which dials raw TCP + `socketDial.startTls` + RFC 6455 directly.
   */
  readonly runDirectFetch?: WebSocketUpgradeFetcher | undefined;
}

const parseWebSocketUrl = (rawUrl: string): {
  readonly target: ProxyRequestTarget;
  readonly path: string;
  readonly httpUrl: string;
} => {
  const parsed = new URL(rawUrl);
  if (
    parsed.protocol !== 'wss:'
    && parsed.protocol !== 'ws:'
    && parsed.protocol !== 'https:'
    && parsed.protocol !== 'http:'
  ) {
    throw new Error(`Unsupported WebSocket dial URL protocol: ${parsed.protocol}`);
  }
  const tls = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
  const port = parsed.port ? Number(parsed.port) : (tls ? 443 : 80);
  const httpScheme = tls ? 'https:' : 'http:';
  const httpUrl = `${httpScheme}//${parsed.host}${parsed.pathname}${parsed.search}`;
  return {
    target: {
      host: normalizeDialHost(parsed.hostname),
      port,
      tls,
      alpn: ['http/1.1'],
    },
    path: `${parsed.pathname}${parsed.search}`,
    httpUrl,
  };
};

export const createWebSocketDialer = (input: CreateWebSocketDialerInput): WebSocketDialer => {
  const plan = resolveFallbackPlan(input.fallbackList, input.runtimeLocation);

  return async (url: string, init?: WebSocketConnectInit): Promise<WebSocketClientConnection> => {
    const { target, path, httpUrl } = parseWebSocketUrl(url);
    const headers: HttpHeaderLines = init?.headers ?? [];
    const subprotocols = init?.subprotocols;
    const signal = init?.signal;
    const request: WebSocketConnectRequest = {
      path,
      headers,
      ...(subprotocols !== undefined ? { subprotocols } : {}),
    };

    const runDirectSocket = async (socketDial: ReturnType<typeof input.socketDial>): Promise<WebSocketClientConnection> => {
      const options: DialOptions = { socketDial, signal };
      return await runUpstreamTransport(
        () => input.runDirectConnect(target, request, options),
        signal,
      );
    };

    return await runTwoPassDial(input, plan, signal, {
      runDirectFetch: async () => {
        if (input.runDirectFetch === undefined) {
          return await runDirectSocket(input.socketDial());
        }
        const directFetch = input.runDirectFetch;
        return await runUpstreamTransport(
          () => wsConnectViaFetch(directFetch, httpUrl, {
            headers,
            ...(subprotocols !== undefined ? { subprotocols } : {}),
            signal,
          }),
          signal,
        );
      },
      runDirectConnect: runDirectSocket,
      runProxied: async (entry, socketDial) => {
        const options: DialOptions = { socketDial, signal };
        if (entry.dialTimeoutMs !== null) options.dialTimeoutMs = entry.dialTimeoutMs;
        return await runUpstreamTransport(
          () => input.runProxied(entry.config, target, request, options),
          signal,
        );
      },
    });
  };
};

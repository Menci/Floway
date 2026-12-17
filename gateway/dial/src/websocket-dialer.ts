import { resolveFallbackPlan, runTwoPassDial, type FallbackDialConfig } from './fallback.ts';
import { runUpstreamTransport } from './transport-error.ts';
import {
  HttpProtocolError,
  WebSocketUpgradeRejectedError,
  wrapNativeWebSocket,
  type Fetcher,
  type HttpHeaderLines,
  type NativeWebSocketLike,
  type WebSocketClientConnection,
  type WebSocketConnectInit,
  type WebSocketDialer,
} from '@floway-dev/http';
import { normalizeDialHost } from '@floway-dev/platform';
import type {
  ProxyConfig,
  ProxyRequestTarget,
  RunDirectConnectWebSocketOptions,
  RunProxiedWebSocketOptions,
  WebSocketConnectRequest,
} from '@floway-dev/proxy';

const MAX_NATIVE_REJECT_BODY_BYTES = 64 * 1024;

type NativeUpgradeResponse = Response & {
  readonly webSocket?: (NativeWebSocketLike & { accept(): void }) | null;
};

export interface CreateWebSocketDialerInput extends FallbackDialConfig {
  readonly runProxied: (
    config: ProxyConfig,
    target: ProxyRequestTarget,
    request: WebSocketConnectRequest,
    options: RunProxiedWebSocketOptions,
  ) => Promise<WebSocketClientConnection>;
  readonly runDirectConnect: (
    target: ProxyRequestTarget,
    request: WebSocketConnectRequest,
    options: RunDirectConnectWebSocketOptions,
  ) => Promise<WebSocketClientConnection>;
  /**
   * Optional runtime fetch supporting `Upgrade: websocket` returning `response.webSocket`
   * (Cloudflare Workers). When omitted (Node.js), `DIRECT_FETCH_ID` delegates to
   * `runDirectConnect`, which speaks native TCP/TLS + RFC 6455 directly.
   */
  readonly runDirectFetch?: Fetcher;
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

const readBoundedResponseBody = async (response: Response): Promise<Uint8Array> => {
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_NATIVE_REJECT_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_NATIVE_REJECT_BODY_BYTES - total;
      const slice = value.byteLength <= remaining ? value : value.subarray(0, remaining);
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength > remaining) break;
    }
  } catch {
    // Best-effort rejection body capture.
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  if (total === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const connectViaDirectFetch = async (
  runDirectFetch: Fetcher,
  httpUrl: string,
  headers: HttpHeaderLines,
  subprotocols: readonly string[] | undefined,
  signal: AbortSignal | undefined,
): Promise<WebSocketClientConnection> => {
  const upgradeHeaders: [string, string][] = [];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (lower === 'upgrade' || lower === 'connection' || lower === 'sec-websocket-protocol') continue;
    upgradeHeaders.push([name, value]);
  }
  upgradeHeaders.push(['Upgrade', 'websocket']);
  if (subprotocols !== undefined && subprotocols.length > 0) {
    upgradeHeaders.push(['Sec-WebSocket-Protocol', subprotocols.join(', ')]);
  }

  const response = await runDirectFetch(httpUrl, {
    method: 'GET',
    headers: upgradeHeaders,
    signal,
  }) as NativeUpgradeResponse;

  const responseHeaders: [string, string][] = [...response.headers.entries()];
  if (response.status !== 101) {
    const body = await readBoundedResponseBody(response);
    throw new WebSocketUpgradeRejectedError({
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      body,
    });
  }

  const ws = response.webSocket;
  if (ws === undefined || ws === null) {
    throw new HttpProtocolError(
      'Runtime fetch returned HTTP 101 without a WebSocket handle',
      'BAD_HEADERS',
      { rfc: 'RFC 6455 §4.1' },
    );
  }
  ws.accept();
  return wrapNativeWebSocket(ws, responseHeaders);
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
      const options: RunDirectConnectWebSocketOptions = { socketDial, signal };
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
          () => connectViaDirectFetch(directFetch, httpUrl, headers, subprotocols, signal),
          signal,
        );
      },
      runDirectConnect: runDirectSocket,
      runProxied: async (entry, socketDial) => {
        const options: RunProxiedWebSocketOptions = { socketDial, signal };
        if (entry.dialTimeoutMs !== null) options.dialTimeoutMs = entry.dialTimeoutMs;
        return await runUpstreamTransport(
          () => input.runProxied(entry.config, target, request, options),
          signal,
        );
      },
    });
  };
};

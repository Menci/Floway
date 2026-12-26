import { formatHostForUri } from './bytes.ts';
import { ProxyDialError } from './dial-error.ts';
import { connectOrDialError } from './dial-target.ts';
import { dialHttpConnect } from './protocols/http-connect.ts';
import { dialReality } from './protocols/reality.ts';
import { dialShadowsocks2022 } from './protocols/shadowsocks-2022.ts';
import { dialShadowsocks } from './protocols/shadowsocks.ts';
import { dialSocks5 } from './protocols/socks5.ts';
import { dialTrojan } from './protocols/trojan.ts';
import { dialVlessTcpTls, dialVlessWsTls } from './protocols/vless.ts';
import type { DialedSocket, DialOptions, DialResult, DialTarget, HttpDialOptions, ProxyRequestTarget, SocketDial } from './types.ts';
import {
  fetchOnStream,
  signalAbortReason,
  wsConnectOnStream,
  type DuplexStream,
  type HttpHeaderLines,
  type HttpRequest,
  type TlsStream,
  type WebSocketClientConnection,
} from '@floway-dev/http';
import type { ProxyConfig } from '@floway-dev/proxy-shared';
import { DEFAULT_DIAL_DEADLINE_MS } from '@floway-dev/proxy-shared';

/**
 * Open a transport-only duplex byte stream to `target.host:target.port`
 * through the named proxy. The returned stream is plain bytes — no inner
 * TLS to the upstream and no HTTP/1.1 framing — so the caller is free to
 * layer those (or anything else) on top.
 */
export const dial = async (
  config: ProxyConfig,
  target: DialTarget,
  options: DialOptions,
): Promise<DialResult> =>
  await withDialDeadline(
    options,
    () => new ProxyDialError(
      `${config.kind}: dial to ${config.host}:${config.port} → ${target.host}:${target.port} exceeded deadline of ${options.dialTimeoutMs ?? DEFAULT_DIAL_DEADLINE_MS}ms`,
      'tcp-connect',
    ),
    innerOptions => dispatchDial(config, target, innerOptions),
  );

const withDialDeadline = async <T>(
  options: DialOptions,
  timeoutError: () => ProxyDialError,
  run: (options: DialOptions) => Promise<T>,
): Promise<T> => {
  const deadlineMs = options.dialTimeoutMs ?? DEFAULT_DIAL_DEADLINE_MS;
  const callerSignal = options.signal;
  if (callerSignal?.aborted) {
    throw signalAbortReason(callerSignal);
  }
  // We multiplex the caller signal and our deadline into a single internal
  // AbortController. Setting the abort `reason` to a ProxyDialError on
  // deadline lets us surface the deadline as a typed error after dispatch
  // unwinds — even if the underlying runner returned a different exception
  // because abort propagation was racy.
  const internal = new AbortController();
  const onCallerAbort = (): void => {
    internal.abort(signalAbortReason(callerSignal!));
  };
  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(
    () => internal.abort(timeoutError()),
    deadlineMs,
  );
  const innerOptions: DialOptions = {
    ...options,
    signal: internal.signal,
  };
  try {
    return await run(innerOptions);
  } catch (err) {
    if (internal.signal.aborted && internal.signal.reason instanceof ProxyDialError) {
      throw internal.signal.reason;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  }
};

const dispatchDial = async (config: ProxyConfig, target: DialTarget, options: DialOptions): Promise<DialResult> => {
  switch (config.kind) {
  case 'http':
    return await dialHttpConnect(config, target, options);
  case 'socks5':
    return await dialSocks5(config, target, options);
  case 'ss':
    return await dialShadowsocks(config, target, options);
  case 'ss2022':
    return await dialShadowsocks2022(config, target, options);
  case 'trojan':
    return await dialTrojan(config, target, options);
  case 'vless-tcp':
    return await dialVlessTcpTls(config, target, options);
  case 'vless-ws':
    return await dialVlessWsTls(config, target, options);
  case 'reality':
    return await dialReality(config, target, options);
  default: {
    const _: never = config;
    throw new Error(`unknown ProxyConfig kind: ${(config as { kind: string }).kind}`);
  }
  }
};

export interface WebSocketConnectRequest {
  readonly path: string;
  readonly headers: HttpHeaderLines;
  readonly subprotocols?: readonly string[];
}

/**
 * Compose `dial` → optional TLS upgrade → `fetchOnStream` into a single
 * call that returns a real HTTP `Response` whose body is the upstream's
 * response body (decrypted, transfer-encoding decoded).
 *
 * The dial-stage deadline applies to dial + outer-TLS + proxy-handshake
 * combined; once `dial()` returns the inner-TLS handshake and the
 * upstream's response time are unbounded by this options surface.
 */
export const runProxiedRequest = async (
  config: ProxyConfig,
  target: ProxyRequestTarget,
  request: HttpRequest,
  options: HttpDialOptions,
): Promise<Response> => {
  // The dialed streams wrap the socket, and cancelling them does not reach it
  // through every protocol.
  let socket: DialedSocket | undefined;
  const socketDial: SocketDial = {
    ...options.socketDial,
    connect: async (...args) => socket = await options.socketDial.connect(...args),
  };
  const dialed = await dial(config, target, { ...options, socketDial });
  try {
    return await runRequestOnStream(dialed, target, request, options);
  } catch (error) {
    void socket?.close().catch(() => {});
    throw error;
  }
};

/**
 * Run one HTTP request on a raw runtime TCP socket. This deliberately shares
 * the post-dial TLS and HTTP/1.1 pipeline with proxy-backed requests; only the
 * transport that produces the first duplex stream differs.
 */
export const runDirectConnectRequest = async (
  target: ProxyRequestTarget,
  request: HttpRequest,
  options: HttpDialOptions,
): Promise<Response> => {
  const socket = await dialDirectConnectSocket(target, options);

  try {
    const response = await runRequestOnStream(socket, target, request, options);
    return closeSocketWithResponse(response, socket, options.signal);
  } catch (error) {
    // Not awaited: closing may wait for a write that never goes through.
    void socket.close().catch(() => {});
    throw error;
  }
};

/**
 * Compose `dial` → optional TLS upgrade (ALPN defaults to `http/1.1` unless
 * `target.alpn` is specified) → RFC 6455 `wsConnectOnStream`, returning a
 * message-level WebSocket client whose handshake signal is detached once 101
 * Switching Protocols completes.
 */
export const runProxiedWebSocket = async (
  config: ProxyConfig,
  target: ProxyRequestTarget,
  request: WebSocketConnectRequest,
  options: DialOptions,
): Promise<WebSocketClientConnection> => {
  const dialed = await dial(config, target, options);
  return await runWebSocketOnStream(dialed, target, request, options);
};

/**
 * Open a WebSocket connection over a raw runtime TCP socket, sharing inner-TLS
 * and RFC 6455 upgrade logic with {@link runProxiedWebSocket}.
 */
export const runDirectConnectWebSocket = async (
  target: ProxyRequestTarget,
  request: WebSocketConnectRequest,
  options: DialOptions,
): Promise<WebSocketClientConnection> => {
  const socket = await dialDirectConnectSocket(target, options);

  try {
    const connection = await runWebSocketOnStream(socket, target, request, options);
    return closeSocketWithWebSocket(connection, socket);
  } catch (error) {
    await socket.close().catch(() => {});
    throw error;
  }
};

const dialDirectConnectSocket = async (
  target: ProxyRequestTarget,
  options: DialOptions,
): Promise<DialedSocket> => {
  const deadlineMs = options.dialTimeoutMs ?? DEFAULT_DIAL_DEADLINE_MS;
  return await withDialDeadline(
    options,
    () => new ProxyDialError(
      `direct-connect: dial to ${target.host}:${target.port} exceeded deadline of ${deadlineMs}ms`,
      'tcp-connect',
    ),
    innerOptions => connectOrDialError(
      innerOptions.socketDial,
      target.host,
      target.port,
      { signal: innerOptions.signal },
    ),
  );
};

// RFC 9110 §7.2: Host = uri-host [ ":" port ]. Omit the port only when it is
// the scheme's default (443 for TLS, 80 for plain TCP) — strict virtual-host
// upstreams treat a bare hostname as requesting the default port.
const defaultHostHeaderValue = (target: ProxyRequestTarget): string => {
  const hostUriPart = formatHostForUri(target.host);
  const defaultPort = target.tls ? 443 : 80;
  return target.port === defaultPort ? hostUriPart : `${hostUriPart}:${target.port}`;
};

const openUpstreamStream = async (
  dialed: DialResult,
  target: ProxyRequestTarget,
  options: {
    readonly socketDial: DialOptions['socketDial'];
    readonly alpn?: string[];
    readonly signal?: AbortSignal | undefined;
  },
): Promise<{ readonly stream: DuplexStream; readonly prefix: Uint8Array | undefined }> => {
  const baseStream: DuplexStream = { readable: dialed.readable, writable: dialed.writable };
  if (!target.tls) {
    return { stream: baseStream, prefix: dialed.prefix };
  }
  try {
    const tls: TlsStream = await options.socketDial.startTls(baseStream, {
      host: target.sni ?? target.host,
      verifyHost: target.verifyHost ?? target.sni ?? target.host,
      alpn: options.alpn ?? target.alpn,
      prefix: dialed.prefix,
      signal: options.signal,
    });
    return { stream: tls, prefix: undefined };
  } catch (cause) {
    // The dialer's framing pump can surface a typed ProxyDialError
    // (CONNECT 4xx, VLESS bad-version, SS auth fail, …) into the
    // handshake as the underlying transport error. Preserve the original
    // stage rather than mis-tagging it as inner-tls.
    if (cause instanceof ProxyDialError) throw cause;
    throw new ProxyDialError('inner tls handshake to upstream failed', 'inner-tls', { cause });
  }
};

const runRequestOnStream = async (
  dialed: DialResult,
  target: ProxyRequestTarget,
  request: HttpRequest,
  options: HttpDialOptions,
): Promise<Response> => {
  let activeStream: DuplexStream = { readable: dialed.readable, writable: dialed.writable };
  try {
    const opened = await openUpstreamStream(dialed, target, {
      socketDial: options.socketDial,
      signal: options.signal,
    });
    activeStream = opened.stream;

    const hasHost = request.headers.some(([name]) => name.toLowerCase() === 'host');
    const headers = hasHost
      ? request.headers
      : [['Host', defaultHostHeaderValue(target)] as const, ...request.headers];
    return await fetchOnStream(activeStream, { ...request, headers }, opened.prefix, options.contentDecoders, options.signal);
  } catch (err) {
    // Any throw past `dial()` means the active stream will never be returned
    // to the caller. Cancel the topmost layer so teardown cascades to every
    // wrapper (userspace TLS, native TLS, proxy framing pump).
    void activeStream.readable.cancel(err).catch(() => {});
    throw err;
  }
};

const runWebSocketOnStream = async (
  dialed: DialResult,
  target: ProxyRequestTarget,
  request: WebSocketConnectRequest,
  options: DialOptions,
): Promise<WebSocketClientConnection> => {
  let activeStream: DuplexStream = { readable: dialed.readable, writable: dialed.writable };
  const callerSignal = options.signal;
  if (callerSignal?.aborted) {
    void activeStream.readable.cancel(signalAbortReason(callerSignal)).catch(() => {});
    throw signalAbortReason(callerSignal);
  }

  // Scope the abort signal strictly to inner-TLS + WebSocket handshake: once
  // 101 completes, the listener detaches so a per-turn signal cannot silently
  // destroy a reused long-lived WebSocket connection.
  const handshakeAbort = new AbortController();
  const onCallerAbort = (): void => {
    handshakeAbort.abort(signalAbortReason(callerSignal!));
  };
  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    const opened = await openUpstreamStream(dialed, target, {
      socketDial: options.socketDial,
      // Default ALPN to HTTP/1.1 for RFC 6455 Upgrade unless `target.alpn` overrides it.
      alpn: target.alpn ?? ['http/1.1'],
      signal: handshakeAbort.signal,
    });
    activeStream = opened.stream;

    let host = defaultHostHeaderValue(target);
    const filteredHeaders: [string, string][] = [];
    for (const [name, value] of request.headers) {
      if (name.toLowerCase() === 'host') {
        host = value;
      } else {
        filteredHeaders.push([name, value]);
      }
    }

    return await wsConnectOnStream(activeStream, {
      host,
      path: request.path,
      headers: filteredHeaders,
      ...(request.subprotocols !== undefined ? { subprotocols: request.subprotocols } : {}),
      prefix: opened.prefix,
      signal: handshakeAbort.signal,
    });
  } catch (err) {
    void activeStream.readable.cancel(err).catch(() => {});
    throw err;
  } finally {
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
};

const closeSocketWithWebSocket = (
  connection: WebSocketClientConnection,
  socket: DialedSocket,
): WebSocketClientConnection => {
  let closePromise: Promise<void> | null = null;
  const closeSocket = (): Promise<void> => {
    closePromise ??= socket.close().catch(() => {});
    return closePromise;
  };
  void connection.closed.then(() => closeSocket());

  return {
    responseHeaders: connection.responseHeaders,
    readable: connection.readable,
    sendText: (payload, opts) => connection.sendText(payload, opts),
    sendBinary: (payload, opts) => connection.sendBinary(payload, opts),
    get isOpen() {
      return connection.isOpen;
    },
    get closeInfo() {
      return connection.closeInfo;
    },
    closed: connection.closed,
    async close(code?: number, reason?: string): Promise<void> {
      try {
        await connection.close(code, reason);
      } finally {
        await closeSocket();
      }
    },
    async abort(reason?: unknown): Promise<void> {
      try {
        await connection.abort(reason);
      } finally {
        await closeSocket();
      }
    },
  };
};

const closeSocketWithResponse = (response: Response, socket: DialedSocket, signal?: AbortSignal): Response => {
  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closePromise ??= socket.close().catch(() => {});
    if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    return closePromise;
  };
  const onAbort = (): void => { void close(); };

  // Reading the body to its end and cancelling it are the ordinary teardown
  // paths, and both of them require someone to still be holding the body. An
  // abort raised after the head arrived has no other way to reach this
  // socket: the dial-stage listener is detached once `withDialDeadline`
  // returns, and the runtime's own `signal` support on connect() covers the
  // handshake only.
  if (signal !== undefined) {
    signal.addEventListener('abort', onAbort, { once: true });
    // addEventListener on an already-aborted signal never fires, so an abort
    // that landed as the head arrived would otherwise be lost.
    if (signal.aborted) void close();
  }

  if (response.body === null) {
    void close();
    return response;
  }

  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          controller.close();
          void close();
        } else {
          controller.enqueue(result.value);
        }
      } catch (error) {
        controller.error(error);
        void close();
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        await close();
      }
    },
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

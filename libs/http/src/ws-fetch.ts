import { signalAbortReason } from './abort.ts';
import { copy, truncateUtf8Bytes } from './bytes.ts';
import { HttpProtocolError, WebSocketUpgradeRejectedError } from './errors.ts';
import { isReplayableBody } from './request-body.ts';
import type {
  HttpHeaderLines,
  NativeWebSocketLike,
  WebSocketClientConnection,
  WebSocketCloseInfo,
  WebSocketConnectInit,
  WebSocketMessage,
  WebSocketSendOptions,
  WebSocketUpgradeFetcher,
} from './types.ts';
import {
  readBoundedRejectionBytes,
  WS_CLOSE_ABNORMAL,
  WS_CLOSE_INTERNAL_ERROR,
  WS_CLOSE_NORMAL,
  WS_REJECT_BODY_CAP,
  WS_RESERVED_HEADER_NAMES,
} from './ws-upgrade.ts';

const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Convert a string, `ArrayBuffer`, or `ArrayBufferView` WebSocket `message`
 * event payload (e.g. from Workers, Node `ws`, or Web `WebSocket` with
 * `binaryType = 'arraybuffer'`) into a portable {@link WebSocketMessage}.
 */
export const toWebSocketMessage = (data: unknown): WebSocketMessage => {
  if (typeof data === 'string') return { kind: 'text', text: data };
  if (data instanceof ArrayBuffer) return { kind: 'binary', bytes: new Uint8Array(data) };
  if (ArrayBuffer.isView(data)) {
    return { kind: 'binary', bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
  }
  throw new TypeError(`Unsupported WebSocket message data: ${typeof data}`);
};

const readStreamToUtf8 = async (
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<string> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const onAbort = (): void => {
    void reader.cancel(signalAbortReason(signal!)).catch(() => {});
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw signalAbortReason(signal);
      if (done) break;
      if (value.byteLength > 0) text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (err) {
    void reader.cancel(err).catch(() => {});
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
};

/**
 * Wrap an already-accepted runtime WebSocket (such as Cloudflare Workers'
 * `response.webSocket` from `fetch(..., { headers: { Upgrade: 'websocket' } })`)
 * behind the portable {@link WebSocketClientConnection} contract.
 */
export const wrapNativeWebSocket = (
  ws: NativeWebSocketLike,
  responseHeaders: HttpHeaderLines,
): WebSocketClientConnection => {
  let controller!: ReadableStreamDefaultController<WebSocketMessage>;
  let closed = false;
  let closeInfo: WebSocketCloseInfo | null = null;
  let resolveClosed!: (info: WebSocketCloseInfo) => void;
  const closedPromise = new Promise<WebSocketCloseInfo>(resolve => {
    resolveClosed = resolve;
  });

  const detach = (): void => {
    ws.removeEventListener('message', onMessage);
    ws.removeEventListener('close', onClose);
    ws.removeEventListener('error', onError);
  };

  const finish = (info: WebSocketCloseInfo, cause?: unknown): void => {
    if (closed) return;
    closed = true;
    closeInfo = info;
    detach();
    resolveClosed(info);
    if (cause !== undefined) {
      controller.error(cause);
    } else {
      try { controller.close(); } catch { /* already closed */ }
    }
  };

  const closeNative = (code: number, reason: string): void => {
    // WHATWG WebSocket.close() (and Cloudflare workerd) only accepts code 1000
    // or 3000-4999 and a UTF-8 reason of at most 123 bytes; passing 1011 or an
    // untruncated reason throws synchronously and leaves the socket open.
    // https://websockets.spec.whatwg.org/#dom-websocket-close
    const wireCode = code === WS_CLOSE_NORMAL || (code >= 3000 && code <= 4999)
      ? code
      : WS_CLOSE_NORMAL;
    const wireReason = fatalUtf8Decoder.decode(truncateUtf8Bytes(reason, 123));
    try {
      ws.close(wireCode, wireReason);
    } catch {
      /* runtime may reject close on an already-closing or errored socket */
    }
  };

  const onMessage = (event: { readonly data: unknown }): void => {
    if (closed) return;
    let message: WebSocketMessage;
    try {
      message = toWebSocketMessage(event.data);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      finish({ code: WS_CLOSE_INTERNAL_ERROR, reason, wasClean: false }, err);
      closeNative(WS_CLOSE_INTERNAL_ERROR, reason);
      return;
    }
    controller.enqueue(message);
  };

  const onClose = (event: { readonly code: number; readonly reason: string; readonly wasClean: boolean }): void => {
    finish({
      code: event.code,
      reason: event.reason,
      wasClean: event.wasClean,
    });
  };

  const onError = (event: unknown): void => {
    const err = event instanceof Error ? event : new Error('WebSocket error');
    finish({ code: WS_CLOSE_ABNORMAL, reason: err.message, wasClean: false }, err);
  };

  const readable = new ReadableStream<WebSocketMessage>({
    start(c) {
      controller = c;
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', onClose);
      ws.addEventListener('error', onError);
    },
    cancel(reason) {
      const code = reason instanceof Error ? WS_CLOSE_INTERNAL_ERROR : WS_CLOSE_NORMAL;
      const text = reason instanceof Error ? reason.message : '';
      finish({ code, reason: text, wasClean: !(reason instanceof Error) });
      closeNative(code, text);
    },
  });

  const assertOpenForSend = (signal?: AbortSignal): void => {
    if (signal?.aborted) throw signalAbortReason(signal);
    if (closed || ws.readyState !== 1) throw new Error('WebSocket connection is closed');
  };

  return {
    responseHeaders,
    readable,
    async sendText(payload, options?: WebSocketSendOptions): Promise<void> {
      assertOpenForSend(options?.signal);
      const text = typeof payload === 'string'
        ? payload
        : await readStreamToUtf8(isReplayableBody(payload) ? payload.open() : payload, options?.signal);
      assertOpenForSend(options?.signal);
      ws.send(text);
    },
    async sendBinary(payload, options?: WebSocketSendOptions): Promise<void> {
      assertOpenForSend(options?.signal);
      ws.send(
        payload.buffer instanceof ArrayBuffer
          ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
          : copy(payload),
      );
    },
    get isOpen() {
      return !closed && ws.readyState === 1;
    },
    get closeInfo() {
      return closeInfo;
    },
    closed: closedPromise,
    async close(code = WS_CLOSE_NORMAL, reason = ''): Promise<void> {
      if (closed) return;
      finish({ code, reason, wasClean: true });
      closeNative(code, reason);
    },
    async abort(reason?: unknown): Promise<void> {
      if (closed) return;
      const err = reason instanceof Error ? reason : new Error(String(reason ?? 'WebSocket aborted'));
      finish({ code: WS_CLOSE_INTERNAL_ERROR, reason: err.message, wasClean: false }, err);
      closeNative(WS_CLOSE_INTERNAL_ERROR, err.message);
    },
  };
};

/**
 * Negotiate a WebSocket upgrade through a runtime `fetch` supporting
 * `Upgrade: websocket` returning `response.webSocket` (e.g. Cloudflare Workers),
 * throwing {@link WebSocketUpgradeRejectedError} on non-101 HTTP rejections.
 */
export const wsConnectViaFetch = async (
  upgradeFetch: WebSocketUpgradeFetcher,
  httpUrl: string,
  init: WebSocketConnectInit = {},
): Promise<WebSocketClientConnection> => {
  const upgradeHeaders: [string, string][] = [];
  for (const [name, value] of init.headers ?? []) {
    if (WS_RESERVED_HEADER_NAMES.has(name.toLowerCase())) {
      throw new HttpProtocolError(
        `caller cannot override reserved WebSocket upgrade header ${JSON.stringify(name)}`,
        'BAD_HEADERS',
      );
    }
    upgradeHeaders.push([name, value]);
  }
  upgradeHeaders.push(['Upgrade', 'websocket']);
  if (init.subprotocols !== undefined && init.subprotocols.length > 0) {
    upgradeHeaders.push(['Sec-WebSocket-Protocol', init.subprotocols.join(', ')]);
  }

  const response = await upgradeFetch(httpUrl, {
    method: 'GET',
    headers: upgradeHeaders,
    signal: init.signal,
  });

  const responseHeaders: [string, string][] = [...response.headers.entries()];
  if (response.status !== 101) {
    const body = response.body === null
      ? new Uint8Array(0)
      : await readBoundedRejectionBytes(response.body.getReader(), WS_REJECT_BODY_CAP, { cancelOnDone: true });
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
      'WebSocket upgrade response returned 101 without a WebSocket handle',
      'BAD_STATUS_LINE',
      { rfc: 'RFC 6455 §4.1' },
    );
  }
  ws.accept();
  return wrapNativeWebSocket(ws, responseHeaders);
};

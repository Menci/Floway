// VLESS dialer composition: two transport variants for the VLESS protocol —
// TCP+TLS and WebSocket+TLS. Both run the shared VLESS framing over the
// outer transport via `vlessFrameOverStream` in vless-core.ts; the WS
// variant inserts `wsUpgradeAndFrame` between the outer TLS and the VLESS
// framing.

import { ProxyDialError } from '../dial-error.ts';
import { assertValidTargetHost, assertValidTargetPort, connectOrDialError } from '../dial-target.ts';
import type { VlessTcpTlsProxyConfig, VlessWsTlsProxyConfig } from '../proxy-config.ts';
import type { DialOptions, DialResult, DialTarget } from '../types.ts';
import { parseUuid, vlessFrameOverStream } from './vless-core.ts';
import {
  HttpProtocolError,
  HttpResponseError,
  isCausedBy,
  mapReadableFailure,
  wsUpgradeAndFrame,
  type DuplexStream,
} from '@floway-dev/http';

export const dialVlessTcpTls = async (
  config: VlessTcpTlsProxyConfig,
  target: DialTarget,
  options: DialOptions,
): Promise<DialResult> => {
  assertValidTargetPort(target.port, 'VLESS');
  assertValidTargetHost(target.host, 'VLESS', { maxBytes: 255 });
  parseUuid(config.uuid);
  const socket = await connectOrDialError(options.socketDial, config.host, config.port, { tls: true, signal: options.signal });

  try {
    return { ...await vlessFrameOverStream(socket, config.uuid, target), close: () => socket.close() };
  } catch (err) {
    void socket.close().catch(() => {});
    throw err;
  }
};

export const dialVlessWsTls = async (
  config: VlessWsTlsProxyConfig,
  target: DialTarget,
  options: DialOptions,
): Promise<DialResult> => {
  assertValidTargetPort(target.port, 'VLESS');
  assertValidTargetHost(target.host, 'VLESS', { maxBytes: 255 });
  parseUuid(config.uuid);
  const socket = await connectOrDialError(options.socketDial, config.host, config.port, { tls: true, signal: options.signal });

  let wsStream: DuplexStream | undefined;
  let framedWsStream: DuplexStream | undefined;
  try {
    try {
      wsStream = await wsUpgradeAndFrame(socket, {
        host: config.wsHost ?? config.host,
        path: config.path,
        signal: options.signal,
      });
    } catch (cause) {
      if (cause instanceof HttpResponseError && !isCausedBy(cause, options.signal?.reason)) {
        throw new ProxyDialError(`VLESS WS upgrade failed: ${cause.message}`, 'proxy-handshake', { cause });
      }
      if (cause instanceof HttpProtocolError && !isCausedBy(cause, options.signal?.reason)) {
        throw new ProxyDialError(`VLESS WS config invalid: ${cause.message}`, 'config', { cause });
      }
      throw cause;
    }
    const mapWsFrameFailure = (cause: unknown): unknown => {
      if (cause instanceof HttpResponseError && !isCausedBy(cause, options.signal?.reason)) {
        return new ProxyDialError(`VLESS WS frame failed: ${cause.message}`, 'proxy-handshake', { cause });
      }
      return cause;
    };
    const wsWriter = wsStream.writable.getWriter();
    const releaseWsWriter = (): void => {
      try { wsWriter.releaseLock(); } catch { /* lock already released */ }
    };
    const mappedWritable = new WritableStream<Uint8Array>({
      async write(chunk) {
        try {
          await wsWriter.write(chunk);
        } catch (cause) {
          releaseWsWriter();
          throw mapWsFrameFailure(cause);
        }
      },
      async close() {
        try {
          await wsWriter.close();
        } catch (cause) {
          throw mapWsFrameFailure(cause);
        } finally {
          releaseWsWriter();
        }
      },
      async abort(reason) {
        try {
          await wsWriter.abort(reason);
        } catch (cause) {
          throw mapWsFrameFailure(cause);
        } finally {
          releaseWsWriter();
        }
      },
    });
    framedWsStream = {
      readable: mapReadableFailure(wsStream.readable, mapWsFrameFailure),
      writable: mappedWritable,
    };
    return { ...await vlessFrameOverStream(framedWsStream, config.uuid, target), close: () => socket.close() };
  } catch (err) {
    const active = framedWsStream ?? wsStream;
    if (active !== undefined) {
      await active.readable.cancel(err).catch(() => {});
      await active.writable.abort(err).catch(() => {});
    }
    void socket.close().catch(() => {});
    throw err;
  }
};

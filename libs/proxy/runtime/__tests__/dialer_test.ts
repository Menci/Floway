import { sha1 } from '@noble/hashes/legacy.js';
import { describe, expect, it, vi } from 'vitest';

import {
  dial,
  runDirectConnectRequest,
  runDirectConnectWebSocket,
  runProxiedRequest,
  runProxiedWebSocket,
} from '../src/dialer.ts';
import { dialSocks5 } from '../src/protocols/socks5.ts';
import type { DialOptions, DialResult, ProxyRequestTarget, SocketDial } from '../src/types.ts';
import { WebSocketUpgradeRejectedError } from '@floway-dev/http';
import type { ProxyConfig } from '@floway-dev/proxy-shared';

const noopStream = (): DialResult => {
  const readable = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
  const writable = new WritableStream<Uint8Array>();
  return { readable, writable };
};

vi.mock('../src/protocols/socks5.ts', () => ({
  dialSocks5: vi.fn(async () => noopStream()),
}));

const target: ProxyRequestTarget = {
  host: 'api.openai.com',
  port: 443,
  tls: true,
};

const stubSocketDial: SocketDial = {
  connect: async () => {
    throw new Error('stub socket dial — tests should not reach here');
  },
  startTls: async () => {
    throw new Error('stub socket dial — tests should not reach here');
  },
};

const baseOptions = (): DialOptions => ({ socketDial: stubSocketDial });

describe('dial deadline', () => {
  it('rejects with a tcp-connect ProxyDialError when the per-call timeout fires', async () => {
    // Wire socks5 to a dialer that never resolves so only the deadline can
    // unstick the call. The dial wrapper's combined controller signals abort
    // through to dispatch on timeout.
    vi.mocked(dialSocks5).mockImplementationOnce(async (_c, _t, opts) => {
      // Hold open until the caller signal aborts; reject with the abort
      // reason so the dial wrapper can surface the deadline error.
      await new Promise<DialResult>((_, reject) => {
        opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason ?? new Error('aborted')), { once: true });
      });
      throw new Error('unreachable');
    });
    const config: ProxyConfig = { kind: 'socks5', host: 'h', port: 1, name: 'h' };
    await expect(
      dial(config, target, { ...baseOptions(), dialTimeoutMs: 50 }),
    ).rejects.toMatchObject({
      name: 'ProxyDialError',
      stage: 'tcp-connect',
    });
  });

  it('rethrows the caller-driven AbortError when the external signal aborts mid-dial', async () => {
    vi.mocked(dialSocks5).mockImplementationOnce(async (_c, _t, opts) => {
      await new Promise<DialResult>((_, reject) => {
        opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason ?? new Error('aborted')), { once: true });
      });
      throw new Error('unreachable');
    });
    const ac = new AbortController();
    const config: ProxyConfig = { kind: 'socks5', host: 'h', port: 1, name: 'h' };
    setTimeout(() => ac.abort(new DOMException('client gone', 'AbortError')), 30);
    await expect(
      dial(config, target, { ...baseOptions(), signal: ac.signal, dialTimeoutMs: 5_000 }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'client gone' });
  });
});

describe('runProxiedRequest — post-dial teardown', () => {
  it('cancels the dialed readable when the inner-TLS step throws past the dial', async () => {
    // Track every cancel attempt directly on the readable so the assertion
    // doesn't depend on cancel-hook semantics (the hook doesn't fire once
    // the underlying source is already done or errored).
    let cancelCalls = 0;
    let lastCancelReason: unknown = undefined;
    vi.mocked(dialSocks5).mockImplementationOnce(async () => {
      const inner = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
      const readable = new Proxy(inner, {
        get(t, prop, recv) {
          if (prop === 'cancel') {
            return (reason: unknown) => {
              cancelCalls++;
              lastCancelReason = reason;
              return Reflect.get(t, prop, recv).call(t, reason);
            };
          }
          return Reflect.get(t, prop, recv);
        },
      });
      const writable = new WritableStream<Uint8Array>();
      return { readable, writable };
    });
    const config: ProxyConfig = { kind: 'socks5', host: 'h', port: 1, name: 'h' };
    await expect(
      runProxiedRequest(config, target, { method: 'GET', path: '/', headers: [] }, baseOptions()),
    ).rejects.toBeInstanceOf(Error);
    expect(cancelCalls).toBeGreaterThan(0);
    expect(lastCancelReason).toBeInstanceOf(Error);
  });

  it('closes the socket to the proxy when the caller aborts while the upstream has not answered', async () => {
    const close = vi.fn(async () => {});
    const connect = async () => ({
      readable: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('HTTP/1.1 200 OK\r\n\r\n')); },
      }),
      writable: new WritableStream<Uint8Array>(),
      close,
    });
    const controller = new AbortController();
    const reason = new Error('client gone');
    setTimeout(() => controller.abort(reason), 5);
    await expect(runProxiedRequest(
      { kind: 'http', host: 'proxy.example.com', port: 8080, tls: false, name: 'proxy' },
      { host: 'api.example.com', port: 80, tls: false },
      { method: 'GET', path: '/', headers: [] },
      { socketDial: { ...stubSocketDial, connect }, signal: controller.signal },
    )).rejects.toBe(reason);

    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('runDirectConnectRequest', () => {
  const makeSocketDial = (responseHead: string, connect: () => void = () => {}, startTls = vi.fn(async () => noopStream())): {
    socketDial: SocketDial;
    written: () => string;
    closeCalls: () => number;
    startTls: ReturnType<typeof vi.fn>;
  } => {
    let writeBuf = new Uint8Array(0);
    let closes = 0;
    return {
      written: () => new TextDecoder().decode(writeBuf),
      closeCalls: () => closes,
      startTls,
      socketDial: {
        startTls,
        connect: async () => {
          connect();
          return {
            writable: new WritableStream<Uint8Array>({
              write(chunk) {
                const next = new Uint8Array(writeBuf.byteLength + chunk.byteLength);
                next.set(writeBuf, 0);
                next.set(chunk, writeBuf.byteLength);
                writeBuf = next;
              },
            }),
            readable: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(responseHead));
                controller.close();
              },
            }),
            close: async () => { closes++; },
          };
        },
      },
    };
  };

  it('sends HTTP directly to the target and closes its socket after the body ends', async () => {
    const direct = makeSocketDial('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    const response = await runDirectConnectRequest(
      { host: 'api.example.com', port: 80, tls: false },
      { method: 'POST', path: '/responses?stream=1', headers: [], body: new TextEncoder().encode('body') },
      { socketDial: direct.socketDial },
    );

    expect(await response.text()).toBe('ok');
    expect(direct.written()).toContain('POST /responses?stream=1 HTTP/1.1\r\n');
    expect(direct.written()).toContain('Host: api.example.com\r\n');
    expect(direct.written()).toContain('Content-Length: 4\r\n');
    expect(direct.written().endsWith('\r\n\r\nbody')).toBe(true);
    expect(direct.closeCalls()).toBe(1);
  });

  // addEventListener on an already-aborted signal never fires, so the abort
  // that lands before the request is sent has to be picked up synchronously.
  it('closes its socket when the caller aborted while it was being dialed', async () => {
    const controller = new AbortController();
    const direct = makeSocketDial('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok', () => controller.abort('client gone'));
    await expect(runDirectConnectRequest(
      { host: 'api.example.com', port: 80, tls: false },
      { method: 'GET', path: '/', headers: [] },
      { socketDial: direct.socketDial, signal: controller.signal },
    )).rejects.toMatchObject({ name: 'AbortError', message: 'client gone' });

    expect(direct.written()).toBe('');
    expect(direct.closeCalls()).toBe(1);
  });

  it('closes its socket when the caller aborts while the upstream has not answered', async () => {
    const controller = new AbortController();
    const direct = makeSocketDial('');
    const { connect } = direct.socketDial;
    direct.socketDial.connect = async (...args) => ({ ...await connect(...args), readable: new ReadableStream<Uint8Array>() });
    const reason = new Error('client gone');
    setTimeout(() => controller.abort(reason), 5);
    await expect(runDirectConnectRequest(
      { host: 'api.example.com', port: 80, tls: false },
      { method: 'GET', path: '/', headers: [] },
      { socketDial: direct.socketDial, signal: controller.signal },
    )).rejects.toBe(reason);

    expect(direct.closeCalls()).toBe(1);
  });

  it('passes an IPv4 literal through as both the TLS host and verification identity', async () => {
    const cause = new Error('certificate rejected');
    const direct = makeSocketDial('', () => {}, vi.fn(async () => { throw cause; }));

    const failure = runDirectConnectRequest(
      { host: '192.0.2.10', port: 443, tls: true },
      { method: 'GET', path: '/v1/models', headers: [] },
      { socketDial: direct.socketDial },
    );

    await expect(failure).rejects.toMatchObject({
      name: 'ProxyDialError',
      stage: 'inner-tls',
      cause,
    });
    expect(direct.startTls).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        host: '192.0.2.10',
        verifyHost: '192.0.2.10',
      }),
    );
    expect(direct.closeCalls()).toBe(1);
  });
});

// Exercises the Host header that runProxiedRequest synthesises when the
// caller leaves it out — RFC 9110 §7.2 wants `host[:port]` with the port
// dropped only when it equals the scheme's default. The dial layer is
// mocked to return a duplex whose write-side captures the request line +
// headers; the canned response keeps fetchOnStream from hanging.
//
// All cases pin target.tls=false to keep the test off the TLS upgrade, which
// won't complete a handshake against a canned response stream. The
// port=443 + tls=false case proves the default-port lookup keys on tls.
describe('runProxiedRequest — Host header synthesis', () => {
  const buildCapturingDial = (responseHead: string): {
    written: () => string;
    setupMock: () => void;
  } => {
    let writeBuf = new Uint8Array(0);
    return {
      written: () => new TextDecoder().decode(writeBuf),
      setupMock: () => {
        vi.mocked(dialSocks5).mockImplementationOnce(async () => {
          const writable = new WritableStream<Uint8Array>({
            write(chunk) {
              const next = new Uint8Array(writeBuf.byteLength + chunk.byteLength);
              next.set(writeBuf, 0);
              next.set(chunk, writeBuf.byteLength);
              writeBuf = next;
            },
          });
          const readable = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode(responseHead));
              c.close();
            },
          });
          return { readable, writable };
        });
      },
    };
  };

  const socks: ProxyConfig = { kind: 'socks5', host: 'p', port: 1, name: 'p' };
  const ok200 = 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n';

  it('includes the port when the upstream is plain HTTP on 443 (non-default for tls=false)', async () => {
    // 443 is HTTPS's default port; on the plain (tls=false) path it's
    // non-default. The Host header must reflect that — strict virtual-host
    // upstreams route on the literal `host:port` value.
    const cap = buildCapturingDial(ok200);
    cap.setupMock();
    await runProxiedRequest(
      socks,
      { host: 'api.example.com', port: 443, tls: false },
      { method: 'GET', path: '/', headers: [] },
      baseOptions(),
    );
    expect(cap.written()).toContain('Host: api.example.com:443\r\n');
  });

  it('wraps an IPv6 literal target in its uri-host envelope (RFC 3986 §3.2.2)', async () => {
    // Per the `DialTarget.host` contract IPv6 literals arrive without the
    // `[…]` envelope; the Host-header synth re-adds them so the value parses
    // as a uri-host. Without the envelope, `2001:db8::1:443` reads as a
    // hostname "2001" with port "db8::1:443" and strict upstreams 400.
    const cap = buildCapturingDial(ok200);
    cap.setupMock();
    await runProxiedRequest(
      socks,
      { host: '2001:db8::1', port: 8080, tls: false },
      { method: 'GET', path: '/', headers: [] },
      baseOptions(),
    );
    expect(cap.written()).toContain('Host: [2001:db8::1]:8080\r\n');
  });
});

describe('runDirectConnectWebSocket & runProxiedWebSocket', () => {
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
  const dec = (u: Uint8Array): string => new TextDecoder().decode(u);
  const base64 = (bytes: Uint8Array): string => {
    let bin = '';
    for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]!);
    return btoa(bin);
  };

  const makeWsDuplex = (onUpgrade?: (requestText: string, send: (chunk: Uint8Array) => void) => void) => {
    let writeBuf = new Uint8Array(0);
    let handshakeHandled = false;
    let readCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const send = (chunk: Uint8Array): void => { readCtrl.enqueue(chunk); };
    const closeReadable = (): void => { try { readCtrl.close(); } catch { /* already closed */ } };
    const readable = new ReadableStream<Uint8Array>({
      start(c) { readCtrl = c; },
    });
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        const next = new Uint8Array(writeBuf.byteLength + chunk.byteLength);
        next.set(writeBuf, 0);
        next.set(chunk, writeBuf.byteLength);
        writeBuf = next;
        if (!handshakeHandled) {
          const text = dec(writeBuf);
          const headEnd = text.indexOf('\r\n\r\n');
          if (headEnd >= 0) {
            handshakeHandled = true;
            if (onUpgrade) {
              onUpgrade(text.slice(0, headEnd), send);
            } else {
              const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(text);
              const accept = base64(sha1(enc(`${keyMatch![1]!.trim()}${WS_GUID}`)));
              send(enc([
                'HTTP/1.1 101 Switching Protocols',
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Accept: ${accept}`,
                '',
                '',
              ].join('\r\n')));
            }
          }
        }
      },
    });
    return { readable, writable, send, closeReadable, writtenText: () => dec(writeBuf) };
  };

  it('forces ALPN http/1.1 on TLS upgrade, honors Host override, detaches handshake signal, and closes socket on teardown', async () => {
    const duplex = makeWsDuplex();
    let closes = 0;
    const startTls = vi.fn(async () => ({
      readable: duplex.readable,
      writable: duplex.writable,
      alpn: 'http/1.1',
    }));
    const socketDial: SocketDial = {
      connect: async () => ({
        readable: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
        writable: new WritableStream<Uint8Array>(),
        close: async () => { closes++; },
      }),
      startTls,
    };

    const handshakeAc = new AbortController();
    const conn = await runDirectConnectWebSocket(
      { host: 'api.example.com', port: 443, tls: true },
      {
        path: '/v1/responses',
        headers: [
          ['Host', 'override.example.com'],
          ['Authorization', 'Bearer sk-1'],
        ],
      },
      { socketDial, signal: handshakeAc.signal },
    );

    expect(startTls).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ host: 'api.example.com', alpn: ['http/1.1'] }),
    );
    expect(duplex.writtenText()).toContain('GET /v1/responses HTTP/1.1\r\n');
    expect(duplex.writtenText()).toContain('Host: override.example.com\r\n');
    expect(duplex.writtenText()).toContain('Authorization: Bearer sk-1\r\n');

    handshakeAc.abort(new DOMException('turn 1 ended', 'AbortError'));
    await new Promise(r => setTimeout(r, 0));
    expect(conn.isOpen).toBe(true);
    expect(closes).toBe(0);

    await conn.close();
    expect(conn.isOpen).toBe(false);
    expect(closes).toBe(1);
  });

  it('closes the direct socket when the upstream rejects the upgrade with non-101', async () => {
    const duplex = makeWsDuplex((_req, send) => {
      send(enc('HTTP/1.1 429 Too Many Requests\r\nContent-Length: 4\r\n\r\nslow'));
    });
    let closes = 0;
    const socketDial: SocketDial = {
      connect: async () => ({
        readable: duplex.readable,
        writable: duplex.writable,
        close: async () => { closes++; },
      }),
      startTls: vi.fn(async () => noopStream()),
    };

    const err = await runDirectConnectWebSocket(
      { host: 'api.example.com', port: 80, tls: false },
      { path: '/ws', headers: [] },
      { socketDial },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WebSocketUpgradeRejectedError);
    expect((err as WebSocketUpgradeRejectedError).status).toBe(429);
    expect(closes).toBe(1);
  });

  it('synthesizes non-default Host port on runProxiedWebSocket and completes round-trip over proxied stream', async () => {
    const duplex = makeWsDuplex();
    vi.mocked(dialSocks5).mockImplementationOnce(async () => ({
      readable: duplex.readable,
      writable: duplex.writable,
    }));
    const socks: ProxyConfig = { kind: 'socks5', host: 'p', port: 1080, name: 'p' };
    const conn = await runProxiedWebSocket(
      socks,
      { host: 'api.example.com', port: 8443, tls: false },
      { path: '/v1/responses', headers: [['X-Test', '1']] },
      baseOptions(),
    );

    expect(duplex.writtenText()).toContain('Host: api.example.com:8443\r\n');
    expect(duplex.writtenText()).toContain('X-Test: 1\r\n');
    expect(conn.isOpen).toBe(true);
    await conn.close();
  });
});

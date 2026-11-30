import { describe, expect, it, vi } from 'vitest';

import { dialSocks5 } from '../../src/protocols/socks5.ts';
import type { Socks5ProxyConfig } from '../../src/proxy-config.ts';
import type { DialOptions, DialTarget, SocketDial } from '../../src/types.ts';
import { makeFakeSocketDial } from '../test-utils/fake-socket-dial.ts';

const target: DialTarget = { host: 'api.openai.com', port: 443 };

const socks5Config = (overrides: Partial<Socks5ProxyConfig> = {}): Socks5ProxyConfig => ({
  kind: 'socks5',
  host: 'proxy.example',
  port: 1080,
  name: 'p',
  ...overrides,
});

const arr = (...bytes: number[]): Uint8Array => Uint8Array.from(bytes);

const expectEqualBytes = (got: Uint8Array, want: number[]): void => {
  expect(Array.from(got)).toEqual(want);
};

describe('dialSocks5 — RFC 1928 no-auth happy path', () => {
  it('writes greeting [0x05 0x01 0x00] and a domain-typed CONNECT request', async () => {
    const fake = makeFakeSocketDial();
    const opts: DialOptions = { socketDial: fake.socketDial };
    const promise = dialSocks5(socks5Config(), target, opts);
    const srv = await fake.awaitConnect();

    // 1) Greeting: VER=0x05, NMETHODS=0x01, METHOD=0x00 (no-auth).
    expectEqualBytes(await srv.read(3), [0x05, 0x01, 0x00]);
    srv.respond(arr(0x05, 0x00));

    // 2) CONNECT request:
    //    VER=0x05, CMD=0x01, RSV=0x00, ATYP=0x03,
    //    DOM_LEN=14, DOM='api.openai.com', PORT=0x01bb (443).
    const head = await srv.read(4);
    expectEqualBytes(head, [0x05, 0x01, 0x00, 0x03]);
    const lenBuf = await srv.read(1);
    expect(lenBuf[0]).toBe('api.openai.com'.length);
    const dom = await srv.read(lenBuf[0]!);
    expect(new TextDecoder().decode(dom)).toBe('api.openai.com');
    const port = await srv.read(2);
    expectEqualBytes(port, [0x01, 0xbb]);

    // Reply and the first upstream bytes can arrive in the same read.
    srv.respond(arr(0x05, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef));

    const result = await promise;
    expect(result.readable).toBeInstanceOf(ReadableStream);

    const reader = result.readable.getReader();
    const { value } = await reader.read();
    expectEqualBytes(value!, [0xde, 0xad, 0xbe, 0xef]);
  });
});

describe('dialSocks5 — RFC 1929 user/pass sub-negotiation', () => {
  it('offers methods 0x00 and 0x02, then runs the user/pass sub-negotiation when selected', async () => {
    const fake = makeFakeSocketDial();
    const promise = dialSocks5(
      socks5Config({ username: 'user', password: 'pass' }),
      target,
      { socketDial: fake.socketDial },
    );
    const srv = await fake.awaitConnect();

    // Greeting offers no-auth + user/pass.
    expectEqualBytes(await srv.read(4), [0x05, 0x02, 0x00, 0x02]);
    // Server picks user/pass.
    srv.respond(arr(0x05, 0x02));

    // RFC 1929 sub-negotiation: VER=0x01, ULEN=4, 'user', PLEN=4, 'pass'.
    const subNeg = await srv.read(1 + 1 + 4 + 1 + 4);
    expectEqualBytes(subNeg, [
      0x01,
      0x04, ...new TextEncoder().encode('user'),
      0x04, ...new TextEncoder().encode('pass'),
    ]);
    srv.respond(arr(0x01, 0x00));

    // CONNECT request follows the same shape.
    await srv.read(4);
    const lenBuf = await srv.read(1);
    await srv.read(lenBuf[0]!);
    await srv.read(2);
    srv.respond(arr(0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0));
    await promise;
  });

  it('rejects auth failure (status != 0x00) as a typed proxy-handshake error', async () => {
    const fake = makeFakeSocketDial();
    const promise = dialSocks5(
      socks5Config({ username: 'u', password: 'p' }),
      target,
      { socketDial: fake.socketDial },
    );
    const srv = await fake.awaitConnect();
    await srv.read(4); // greeting
    srv.respond(arr(0x05, 0x02));
    await srv.read(1 + 1 + 1 + 1 + 1); // sub-neg
    srv.respond(arr(0x01, 0x01)); // status=1 → failure

    await expect(promise).rejects.toMatchObject({
      name: 'ProxyDialError',
      stage: 'proxy-handshake',
    });
  });
});

const drainConnectRequest = async (
  srv: { read: (n: number) => Promise<Uint8Array> },
): Promise<void> => {
  await srv.read(4);
  const lenBuf = await srv.read(1);
  await srv.read(lenBuf[0]!);
  await srv.read(2);
};

describe('dialSocks5 — RFC 1928 method-select negotiation', () => {
  // RFC 1928 §3: the server picks one method from the client's list, or
  // returns 0xff if none is acceptable. The client MUST close on 0xff.
  it('rejects a server-picked method we did not offer (e.g. 0x03 CHAP)', async () => {
    const fake = makeFakeSocketDial();
    const promise = dialSocks5(socks5Config(), target, { socketDial: fake.socketDial });
    const srv = await fake.awaitConnect();
    await srv.read(3);
    srv.respond(arr(0x05, 0x03));
    await expect(promise).rejects.toMatchObject({
      name: 'ProxyDialError',
      stage: 'proxy-handshake',
    });
  });
});

describe('dialSocks5 — RFC 1929 user/pass length boundaries', () => {
  it('rejects a 256-byte password before any I/O', async () => {
    const fake = makeFakeSocketDial();
    await expect(dialSocks5(
      socks5Config({ username: 'u', password: 'p'.repeat(256) }),
      target,
      { socketDial: fake.socketDial },
    )).rejects.toMatchObject({
      name: 'ProxyDialError',
      stage: 'config',
    });
    expect(fake.connectCount()).toBe(0);
  });
});

describe('dialSocks5 — RFC 1928 §6 reply field codes', () => {
  // Each rep code surfaces as a typed proxy-handshake error.
  const REP_CODES: Array<[number, string]> = [
    [0x01, 'general'],
    [0x05, 'connection refused'],
  ];

  for (const [code, label] of REP_CODES) {
    it(`surfaces rep=0x${code.toString(16).padStart(2, '0')} (${label}) as proxy-handshake status=${code}`, async () => {
      const fake = makeFakeSocketDial();
      const promise = dialSocks5(socks5Config(), target, { socketDial: fake.socketDial });
      const srv = await fake.awaitConnect();
      await srv.read(3);
      srv.respond(arr(0x05, 0x00));
      await drainConnectRequest(srv);
      srv.respond(new Uint8Array([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      await expect(promise).rejects.toMatchObject({
        name: 'ProxyDialError',
        stage: 'proxy-handshake',
      });
    });
  }
});

describe('dialSocks5 — stream and lock cleanup', () => {
  it('releases reader and writer locks when the handshake fails', async () => {
    const cancel = vi.fn();
    const close = vi.fn(async () => {});
    const readable = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(arr(0x05, 0xff)); },
      cancel,
    });
    const writable = new WritableStream<Uint8Array>();
    const socketDial: SocketDial = {
      connect: async () => ({ readable, writable, close }),
      startTls: async () => { throw new Error('unused'); },
    };
    await expect(dialSocks5(socks5Config(), target, { socketDial })).rejects.toMatchObject({
      name: 'ProxyDialError',
      stage: 'proxy-handshake',
    });
    expect(readable.locked).toBe(false);
    expect(writable.locked).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('cancels the underlying reader and closes the socket when the post-handshake stream is cancelled', async () => {
    const cancel = vi.fn();
    const close = vi.fn(async () => {});
    let readableController!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        readableController = controller;
        controller.enqueue(arr(0x05, 0x00));
      },
      cancel,
    });
    let writes = 0;
    const writable = new WritableStream<Uint8Array>({
      write() {
        writes += 1;
        if (writes === 2) readableController.enqueue(arr(0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0));
      },
    });
    const socketDial: SocketDial = {
      connect: async () => ({ readable, writable, close }),
      startTls: async () => { throw new Error('unused'); },
    };
    const result = await dialSocks5(socks5Config(), target, { socketDial });
    const reason = new Error('consumer abandoned');
    await result.readable.cancel(reason);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    expect(readable.locked).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

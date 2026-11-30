import { describe, expect, it, vi } from 'vitest';

import { dialReality } from '../../src/protocols/reality.ts';
import type { RealityProxyConfig } from '../../src/proxy-config.ts';
import type { DialTarget, SocketDial } from '../../src/types.ts';
import { HttpTransportError } from '@floway-dev/http';

const tlsHooks = vi.hoisted((): {
  onHandshake: (() => void) | undefined;
  onTlsEnd: ((error?: unknown) => void) | undefined;
  writeImpl: ((chunk: Uint8Array) => Promise<void>) | undefined;
  handleReceivedBytesImpl: ((chunk: Uint8Array) => Promise<void>) | undefined;
} => ({
  onHandshake: undefined,
  onTlsEnd: undefined,
  writeImpl: undefined,
  handleReceivedBytesImpl: undefined,
}));

vi.mock('@reclaimprotocol/tls', () => ({
  setCryptoImplementation: vi.fn(),
  makeTLSClient: vi.fn((opts: { onHandshake?: () => void; onTlsEnd?: (error?: unknown) => void }) => {
    tlsHooks.onHandshake = opts.onHandshake;
    tlsHooks.onTlsEnd = opts.onTlsEnd;
    return {
      async startHandshake() {
        tlsHooks.onHandshake?.();
      },
      async write(chunk: Uint8Array) {
        if (tlsHooks.writeImpl !== undefined) {
          await tlsHooks.writeImpl(chunk);
        }
      },
      async handleReceivedBytes(chunk: Uint8Array) {
        if (tlsHooks.handleReceivedBytesImpl !== undefined) {
          await tlsHooks.handleReceivedBytesImpl(chunk);
        }
      },
      async end() {},
    };
  }),
}));

const target: DialTarget = { host: 'api.openai.com', port: 443 };

const validPub = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

const realityConfig: RealityProxyConfig = {
  kind: 'reality',
  uuid: '11111111-2222-3333-4444-555555555555',
  publicKey: validPub,
  serverName: 'www.cloudflare.com',
  host: 'h',
  port: 443,
  name: 'r',
};

const connectStub = (): { socketDial: SocketDial; push: (chunk: Uint8Array) => void } => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
  });
  const writable = new WritableStream<Uint8Array>();
  return {
    socketDial: {
      connect: async () => ({ readable, writable, close: async () => {} }),
      startTls: async () => { throw new Error('unused'); },
    },
    push: chunk => controller.enqueue(chunk),
  };
};

describe('dialReality — post-handshake TLS error classification', () => {
  it('wraps post-handshake onTlsEnd errors in HttpTransportError and propagates them on subsequent writes', async () => {
    tlsHooks.writeImpl = undefined;
    tlsHooks.handleReceivedBytesImpl = undefined;
    const { socketDial } = connectStub();
    const result = await dialReality(realityConfig, target, { socketDial });

    const alert = new Error('Fatal alert: bad_record_mac');
    tlsHooks.onTlsEnd?.(alert);

    const readErr = await result.readable.getReader().read().catch((cause: unknown) => cause);
    expect(readErr).toBeInstanceOf(HttpTransportError);
    expect((readErr as HttpTransportError).cause).toBe(alert);

    const writeErr = await result.writable.getWriter().write(new Uint8Array([1])).catch((cause: unknown) => cause);
    expect(writeErr).toBeInstanceOf(HttpTransportError);
    expect((writeErr as HttpTransportError).cause).toBe(alert);
  });

  it('wraps post-handshake record decryption errors and write-after-clean-close errors in HttpTransportError', async () => {
    tlsHooks.writeImpl = undefined;
    const recordErr = new Error('TLS record decrypt failed');
    tlsHooks.handleReceivedBytesImpl = async () => { throw recordErr; };
    const { socketDial, push } = connectStub();
    const result = await dialReality(realityConfig, target, { socketDial });

    push(new Uint8Array([0x17, 0x03, 0x03, 0x00, 0x01, 0xff]));
    const readErr = await result.readable.getReader().read().catch((cause: unknown) => cause);
    expect(readErr).toBeInstanceOf(HttpTransportError);
    expect((readErr as HttpTransportError).cause).toBe(recordErr);

    tlsHooks.handleReceivedBytesImpl = undefined;
    tlsHooks.writeImpl = undefined;
    const second = connectStub();
    const res2 = await dialReality(realityConfig, target, { socketDial: second.socketDial });
    tlsHooks.writeImpl = async () => { throw new Error('Handshake not done'); };
    tlsHooks.onTlsEnd?.(undefined);
    const writeErr = await res2.writable.getWriter().write(new Uint8Array([1])).catch((cause: unknown) => cause);
    expect(writeErr).toBeInstanceOf(HttpTransportError);
  });
});

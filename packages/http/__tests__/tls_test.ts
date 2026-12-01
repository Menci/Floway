import { readFile } from 'node:fs/promises';

import * as reclaimTls from '@reclaimprotocol/tls';
import { webcryptoCrypto } from '@reclaimprotocol/tls/webcrypto';
import { describe, expect, it } from 'vitest';

import { connectRaw, startFixtureTlsServer } from './test-utils/tls-server.ts';
import { makeFakeDuplex } from './test-utils.ts';
import { HttpTransportError } from '../src/errors.ts';
import { userspaceTls } from '../src/tls.ts';

const { loadX509FromPem, setCryptoImplementation, verifyCertificateChain } = reclaimTls;

const startObservedHandshake = (
  host: string,
): {
  fake: ReturnType<typeof makeFakeDuplex>;
  abort: AbortController;
  handshake: ReturnType<typeof userspaceTls>;
} => {
  const fake = makeFakeDuplex();
  const abort = new AbortController();
  const handshake = userspaceTls(
    { readable: fake.readable, writable: fake.writable },
    { host, signal: abort.signal },
  );
  handshake.catch(() => { /* expected when the observation aborts */ });
  return { fake, abort, handshake };
};

const clientHelloServerName = (record: Uint8Array): string | undefined => {
  let offset = 5;
  if (record[offset++] !== 0x01) throw new Error('expected ClientHello');
  offset += 3; // handshake length
  offset += 2 + 32; // legacy version + random
  const sessionIdLength = record[offset++]!;
  offset += sessionIdLength;
  const cipherSuitesLength = (record[offset]! << 8) | record[offset + 1]!;
  offset += 2 + cipherSuitesLength;
  const compressionMethodsLength = record[offset++]!;
  offset += compressionMethodsLength;
  const extensionsLength = (record[offset]! << 8) | record[offset + 1]!;
  offset += 2;
  const extensionsEnd = offset + extensionsLength;

  while (offset < extensionsEnd) {
    const type = (record[offset]! << 8) | record[offset + 1]!;
    const length = (record[offset + 2]! << 8) | record[offset + 3]!;
    offset += 4;
    if (type === 0) {
      const nameListLength = (record[offset]! << 8) | record[offset + 1]!;
      let nameOffset = offset + 2;
      const nameListEnd = nameOffset + nameListLength;
      while (nameOffset < nameListEnd) {
        const nameType = record[nameOffset++]!;
        const nameLength = (record[nameOffset]! << 8) | record[nameOffset + 1]!;
        nameOffset += 2;
        if (nameType === 0) {
          return new TextDecoder().decode(record.slice(nameOffset, nameOffset + nameLength));
        }
        nameOffset += nameLength;
      }
      return undefined;
    }
    offset += length;
  }
  return undefined;
};

describe('userspaceTls — handshake failure', () => {
  it('rejects with an AbortError when the signal aborts AFTER the ClientHello but before the ServerHello', async () => {
    const fake = makeFakeDuplex();
    const ac = new AbortController();
    const promise = userspaceTls(
      { readable: fake.readable, writable: fake.writable },
      { host: 'example.com', signal: ac.signal },
    );
    await fake.firstWrite();
    ac.abort(new DOMException('cancel after ClientHello', 'AbortError'));
    await expect(promise).rejects.toMatchObject({
      name: 'AbortError',
      message: expect.stringContaining('cancel after ClientHello'),
    });
  });
});

describe('userspaceTls — prefix coalescing', () => {
  it('emits the prefix bytes ahead of the ClientHello in the same first write', async () => {
    const fake = makeFakeDuplex();
    const ac = new AbortController();
    const handshake = userspaceTls(
      { readable: fake.readable, writable: fake.writable },
      {
        host: 'example.com',
        signal: ac.signal,
        prefix: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      },
    );
    handshake.catch(() => { /* expected — we abort below */ });

    const written = await fake.firstWrite();
    expect(written[0]).toBe(0xde);
    expect(written[1]).toBe(0xad);
    expect(written[2]).toBe(0xbe);
    expect(written[3]).toBe(0xef);
    // Index 4 is the start of the TLS record (type=Handshake).
    expect(written[4]).toBe(0x16);

    ac.abort(new DOMException('done', 'AbortError'));
    await handshake.catch(() => { /* expected */ });
  });

  it('includes SNI for a DNS hostname', async () => {
    const host = 'sni-test.example';
    const { fake, abort, handshake } = startObservedHandshake(host);

    expect(clientHelloServerName(await fake.firstWrite())).toBe(host);

    abort.abort(new DOMException('done', 'AbortError'));
    await handshake.catch(() => { /* expected */ });
  });

  it.each(['192.0.2.10', '2001:db8::1'])(
    'omits SNI for the IP literal %s',
    async host => {
      const { fake, abort, handshake } = startObservedHandshake(host);

      expect(clientHelloServerName(await fake.firstWrite())).toBeUndefined();

      abort.abort(new DOMException('done', 'AbortError'));
      await handshake.catch(() => { /* expected */ });
    },
  );

  it.each([
    '',
    '192.0.2.256',
    '0xC0.0.2.10',
    '192.0.2.10:443',
    '2001:db8::1::1',
    '2001:db8::1%eth0',
    '[2001:db8::1]',
  ])('rejects invalid identity %j before writing a ClientHello', async host => {
    const fake = makeFakeDuplex();

    await expect(userspaceTls(
      { readable: fake.readable, writable: fake.writable },
      { host },
    )).rejects.toThrow();
    expect(fake.written()).toHaveLength(0);
  });
});

const quietLogger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() { return quietLogger; },
};

const loadFixtureCertificate = async (name: string) =>
  loadX509FromPem(await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const verifyFixtureCertificate = async (
  certificate: Parameters<typeof verifyCertificateChain>[0][number],
  host: string,
): Promise<void> => {
  setCryptoImplementation(webcryptoCrypto);
  await verifyCertificateChain(
    [certificate],
    host,
    quietLogger,
    undefined,
    [certificate],
  );
};

const verifyFixtureIdentity = async (fixture: string, host: string): Promise<void> => {
  await verifyFixtureCertificate(await loadFixtureCertificate(fixture), host);
};

describe('userspaceTls — certificate reference identity', () => {
  it('rejects a mismatched IPv4 iPAddress SAN', async () => {
    await expect(verifyFixtureIdentity('ip-san.generated.pem', '192.0.2.11'))
      .rejects.toThrow('not for host');
  });

  it('matches equivalent IPv6 text forms by address bytes', async () => {
    await expect(
      verifyFixtureIdentity('ip-san.generated.pem', '2001:0db8:0:0:0:0:0:1'),
    ).resolves.toBeUndefined();
  });

  it('does not treat an IP-valued CN or DNS SAN as an IP identity', async () => {
    await expect(verifyFixtureIdentity('ip-cn-dns-san.generated.pem', '192.0.2.10'))
      .rejects.toThrow('not for host');
  });
});

describe('userspaceTls — checkServerIdentity', () => {
  // The fixture's leaf chains to no root the library ships. A case that
  // expects the callback's error therefore also proves the ordering: the
  // callback runs before chain validation, which would otherwise reject first.
  it('receives verifyHost and the presented leaf, and can reject', async () => {
    const seen: Array<{ identity: string; cn: unknown; san: string | undefined }> = [];
    const chain = await startFixtureTlsServer();
    try {
      await expect(userspaceTls(await connectRaw(chain.port), {
        host: 'localhost',
        verifyHost: 'api.example.test',
        checkServerIdentity: (identity, certificate) => {
          seen.push({ identity, cn: certificate.subject.CN, san: certificate.subjectaltname });
          return new Error('stop after observing');
        },
      })).rejects.toThrow(/stop after observing/);
    } finally {
      await chain.close();
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]!.identity).toBe('api.example.test');
    expect(seen[0]!.san).toContain('DNS:localhost');
    expect(seen[0]!.san).toContain('DNS:api.example.test');
  });

  it('still enforces chain trust when the callback accepts', async () => {
    const chain = await startFixtureTlsServer();
    try {
      await expect(userspaceTls(await connectRaw(chain.port), {
        host: 'localhost',
        verifyHost: 'not-in-the-certificate.example',
        checkServerIdentity: () => undefined,
      })).rejects.toThrow(/does not chain to a trusted root|Missing issuer/);
    } finally {
      await chain.close();
    }
  });

  it('cannot be bypassed by insecure', async () => {
    const chain = await startFixtureTlsServer();
    let calls = 0;
    try {
      const secure = await userspaceTls(await connectRaw(chain.port), {
        host: 'localhost',
        insecure: true,
        checkServerIdentity: () => { calls++; return undefined; },
      });
      await secure.readable.cancel();
    } finally {
      await chain.close();
    }
    expect(calls).toBe(0);
  });

  it('tags TLS verification, EOF, and alert failures as HttpTransportError while preserving transport and callback bugs', async () => {
    const chain = await startFixtureTlsServer();
    try {
      const identityErr = new Error('hostname mismatch');
      const identityFailure = await userspaceTls(await connectRaw(chain.port), {
        host: 'localhost',
        verifyHost: 'api.example.test',
        checkServerIdentity: () => identityErr,
      }).catch((err: unknown) => err);
      expect(identityFailure).toBeInstanceOf(HttpTransportError);
      expect((identityFailure as HttpTransportError).cause).toBe(identityErr);

      const trustFailure = await userspaceTls(await connectRaw(chain.port), {
        host: 'localhost',
        verifyHost: 'not-in-the-certificate.example',
        checkServerIdentity: () => undefined,
      }).catch((err: unknown) => err);
      expect(trustFailure).toBeInstanceOf(HttpTransportError);

      const callbackBug = new TypeError('unexpected identity callback failure');
      await expect(userspaceTls(await connectRaw(chain.port), {
        host: 'localhost',
        checkServerIdentity: () => { throw callbackBug; },
      })).rejects.toBe(callbackBug);
    } finally {
      await chain.close();
    }

    const eofFake = makeFakeDuplex();
    eofFake.endResponse();
    const eofFailure = await userspaceTls(eofFake, { host: 'example.com' }).catch((err: unknown) => err);
    expect(eofFailure).toBeInstanceOf(HttpTransportError);
    expect(eofFake.readable.locked).toBe(false);
    expect(eofFake.writable.locked).toBe(false);

    const transportBug = new TypeError('underlying socket bug');
    const brokenReadable = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(transportBug); },
    });
    await expect(userspaceTls(
      { readable: brokenReadable, writable: new WritableStream() },
      { host: 'example.com' },
    )).rejects.toBe(transportBug);
  });
});

describe('userspaceTls — post-handshake errors and writes after TLS end', () => {
  it('wraps post-handshake TLS record corruption as HttpTransportError and reuses it on subsequent writes', async () => {
    const chain = await startFixtureTlsServer();
    try {
      const raw = await connectRaw(chain.port);
      let corruptNext = false;
      const reader = raw.readable.getReader();
      const interceptedReadable = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { value, done } = await reader.read();
          if (done) {
            reader.releaseLock();
            controller.close();
            return;
          }
          if (corruptNext) {
            corruptNext = false;
            const tampered = new Uint8Array(value);
            tampered[tampered.byteLength - 1] = tampered[tampered.byteLength - 1]! ^ 0xff;
            controller.enqueue(tampered);
            return;
          }
          controller.enqueue(value);
        },
        cancel(reason) {
          return reader.cancel(reason).finally(() => {
            try { reader.releaseLock(); } catch { /* already released */ }
          });
        },
      });
      const secure = await userspaceTls(
        { readable: interceptedReadable, writable: raw.writable },
        { host: 'localhost', insecure: true },
      );
      corruptNext = true;
      const writer = secure.writable.getWriter();
      await writer.write(new TextEncoder().encode('ping'));

      const readErr = await secure.readable.getReader().read().catch((err: unknown) => err);
      expect(readErr).toBeInstanceOf(HttpTransportError);

      const writeErr = await writer.write(new TextEncoder().encode('after-corrupt')).catch((err: unknown) => err);
      expect(writeErr).toBe(readErr);
      writer.releaseLock();
    } finally {
      await chain.close();
    }
  });

  it('wraps writes after clean TLS close as HttpTransportError instead of leaking raw library errors', async () => {
    const chain = await startFixtureTlsServer();
    try {
      const raw = await connectRaw(chain.port);
      const secure = await userspaceTls(raw, { host: 'localhost', insecure: true });
      const writer = secure.writable.getWriter();
      const reader = secure.readable.getReader();

      // Cancel the readable side to drive tlsClient.end() cleanly while leaving
      // the writable open so the next write hits the ended TLS state.
      await reader.cancel();
      const writeErr = await writer.write(new TextEncoder().encode('after-end')).catch((err: unknown) => err);
      expect(writeErr).toBeInstanceOf(HttpTransportError);
      writer.releaseLock();
    } finally {
      await chain.close();
    }
  });

  it('wraps a mid-write TLS teardown failure as HttpTransportError rather than leaking raw library errors', async () => {
    const chain = await startFixtureTlsServer();
    try {
      const raw = await connectRaw(chain.port);
      let rawController!: ReadableStreamDefaultController<Uint8Array>;
      const rawReader = raw.readable.getReader();
      let pumpDone = false;
      let holdCloseNotify = false;
      const heldRecords: Uint8Array[] = [];
      const closeNotifyBuffered = Promise.withResolvers<void>();
      const interceptedReadable = new ReadableStream<Uint8Array>({
        start(controller) {
          rawController = controller;
          void (async () => {
            try {
              while (!pumpDone) {
                const { value, done } = await rawReader.read();
                if (done) break;
                if (holdCloseNotify) {
                  heldRecords.push(value);
                  closeNotifyBuffered.resolve();
                  continue;
                }
                controller.enqueue(value);
              }
            } catch { /* closed */ } finally {
              try { rawReader.releaseLock(); } catch { /* already released */ }
            }
          })();
        },
        cancel(reason) {
          pumpDone = true;
          return rawReader.cancel(reason).catch(() => {});
        },
      });
      let flushHeldOnWrite = false;
      const rawWriter = raw.writable.getWriter();
      const interceptedWritable = new WritableStream<Uint8Array>({
        write(chunk) {
          if (flushHeldOnWrite) {
            flushHeldOnWrite = false;
            for (const record of heldRecords) rawController.enqueue(record);
            heldRecords.length = 0;
          }
          return rawWriter.write(chunk);
        },
        close() { return rawWriter.close().finally(() => rawWriter.releaseLock()); },
        abort(reason) { return rawWriter.abort(reason).finally(() => rawWriter.releaseLock()); },
      });

      const secure = await userspaceTls(
        { readable: interceptedReadable, writable: interceptedWritable },
        { host: 'localhost', insecure: true },
      );
      const writer = secure.writable.getWriter();
      // Hold the server's close-notify (sent when we close the server or when
      // the server echoes a bad record), then inject it mid-write while a large
      // multi-record write is iterating through tlsClient.write().
      holdCloseNotify = true;
      // Trigger a real TLS 1.3 fatal alert / close from the peer by sending a
      // truncated/corrupted raw record directly on the socket, or hold the
      // peer's reply to a corrupted client record.
      await rawWriter.write(new Uint8Array([0x17, 0x03, 0x03, 0x00, 0x18, ...new Uint8Array(24).fill(0x55)]));
      await closeNotifyBuffered.promise;

      flushHeldOnWrite = true;
      // 256 KiB spans 16 TLS records (16 KiB each), giving the reader pump time
      // to process the server's fatal alert and call tlsClient.end() mid-write.
      const bigWrite = writer.write(new Uint8Array(256 * 1024));
      const readErr = await secure.readable.getReader().read().catch((err: unknown) => err);
      const writeErr = await bigWrite.catch((err: unknown) => err);
      expect(readErr).toBeInstanceOf(HttpTransportError);
      expect(writeErr).toBe(readErr);
      writer.releaseLock();
    } finally {
      await chain.close();
    }
  });
});

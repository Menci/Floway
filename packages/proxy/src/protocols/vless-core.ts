// Shared VLESS core: write VLESS header to a transport, peel the server's
// reply prefix off the readable, and return the post-framing duplex stream.
// Callers must pass a transport whose framing/TLS is already established.

import { concat, copy, encodeAtypAddress } from '../bytes.ts';
import { ProxyDialError } from '../dial-error.ts';
import { hexDecode } from '../encoding.ts';
import type { DialTarget } from '../types.ts';
import type { DuplexStream } from '@floway-dev/http';

export const vlessFrameOverStream = async (
  transport: DuplexStream,
  uuid: string,
  target: DialTarget,
): Promise<DuplexStream> => {
  const header = buildVlessHeader(uuid, target);
  const writer = transport.writable.getWriter();
  try {
    await writer.write(header);
  } finally {
    writer.releaseLock();
  }

  const stripped = stripVlessReplyPrefix(transport.readable);

  return { readable: stripped, writable: transport.writable };
};

/**
 * VLESS request header.
 *
 *   ver=0x00 | UUID[16] | addonsLen=0 | cmd=0x01 (TCP)
 *     | port[BE] | ATYP | addr | payload…
 *
 * ATYP values (xtls.github.io/development/protocols/vless.html):
 *   0x01 IPv4 (4 raw octets)
 *   0x02 Domain (1-byte length + domain bytes)
 *   0x03 IPv6 (16 raw octets)
 *
 * Note the numbering is distinct from SOCKS5 / Shadowsocks (which use
 * 0x01 v4, 0x03 domain, 0x04 v6) — confusing the two encodings is the
 * exact failure mode this builder discriminates against.
 */
const buildVlessHeader = (uuid: string, target: DialTarget): Uint8Array => {
  const uuidBytes = parseUuid(uuid);
  const addr = encodeAtypAddress(target.host, { v4: 0x01, domain: 0x02, v6: 0x03 });
  const header = new Uint8Array(1 + 16 + 1 + 0 + 1 + 2 + addr.byteLength);
  let off = 0;
  header[off++] = 0x00;
  header.set(uuidBytes, off); off += 16;
  header[off++] = 0x00;
  header[off++] = 0x01;
  header[off++] = (target.port >> 8) & 0xff;
  header[off++] = target.port & 0xff;
  header.set(addr, off);
  return header;
};

export const parseUuid = (s: string): Uint8Array => {
  const hex = s.replace(/-/g, '');
  if (hex.length !== 32 || !/^[0-9a-fA-F]+$/.test(hex)) {
    // UUIDs are VLESS credentials. Carry the raw value only on `cause`
    // so it stays out of the dial error's message, which callers
    // typically render verbatim into logs and error reports.
    throw new ProxyDialError('VLESS: malformed UUID', 'config', { cause: { uuid: s } });
  }
  return hexDecode(hex);
};

const stripVlessReplyPrefix = (source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
  const reader = source.getReader();
  let stripped = false;
  let buf = new Uint8Array(0);
  let cancelled = false;
  let released = false;
  let closing: Promise<void> | undefined;

  const releaseReader = (): void => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };

  const closeReader = (reason?: unknown): Promise<void> => {
    if (closing !== undefined) return closing;
    if (released) return Promise.resolve();
    closing = (async () => {
      try {
        await reader.cancel(reason);
      } catch {
        // Underlying transport may already be closed or errored.
      } finally {
        releaseReader();
      }
    })();
    return closing;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!stripped) {
          while (buf.byteLength < 2) {
            const r = await reader.read();
            if (cancelled) return;
            if (r.done) {
              releaseReader();
              controller.error(new ProxyDialError('VLESS reply: EOF before prefix', 'proxy-handshake'));
              return;
            }
            buf = concat(buf, r.value);
          }
          // Fail closed with a typed proxy-handshake error so non-VLESS
          // bytes never reach the payload stream and surface as an opaque
          // downstream failure.
          if (buf[0] !== 0x00) {
            const error = new ProxyDialError(`VLESS reply: bad version 0x${buf[0]!.toString(16)}`, 'proxy-handshake');
            await closeReader(error);
            if (!cancelled) controller.error(error);
            return;
          }
          const addonsLen = buf[1]!;
          while (buf.byteLength < 2 + addonsLen) {
            const r = await reader.read();
            if (cancelled) return;
            if (r.done) {
              releaseReader();
              controller.error(new ProxyDialError('VLESS reply: EOF in addons', 'proxy-handshake'));
              return;
            }
            buf = concat(buf, r.value);
          }
          stripped = true;
          const remainder = copy(buf.subarray(2 + addonsLen));
          if (remainder.byteLength) {
            controller.enqueue(remainder);
            return;
          }
        }
        const r = await reader.read();
        if (cancelled) return;
        if (r.done) {
          releaseReader();
          controller.close();
        } else {
          controller.enqueue(copy(r.value));
        }
      } catch (err) {
        if (cancelled) return;
        releaseReader();
        throw err;
      }
    },
    async cancel(reason) {
      cancelled = true;
      await closeReader(reason);
    },
  });
};

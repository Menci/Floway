// Shadowsocks AEAD-2018 dialer.
//
// Spec: https://shadowsocks.org/doc/aead.html (SIP004 + SIP007).
//
// TCP frame layout:
//   [random salt][len(2B BE) + tag(16B)][payload(<=16K) + tag(16B)]…
//
// Master key:
//   EVP_BytesToKey(password) — MD5-chained: M0 = MD5(password); Mi = MD5(M(i-1) || password); concat to keyLen.
//
// Subkey (per direction):
//   subkey = HKDF-SHA1(masterKey, salt, "ss-subkey", keyLen)
//
// Nonce:
//   12-byte LE counter, starts at 0, +1 per AEAD op.
//
// First plaintext chunk: SOCKS5-style address: [ATYP][addr][port BE]

import { hkdf } from '@noble/hashes/hkdf.js';
import { md5, sha1 } from '@noble/hashes/legacy.js';

import { concat, encodeAtypAddress, randomBytes } from '../bytes.ts';
import { ProxyDialError } from '../dial-error.ts';
import { assertValidTargetHost, assertValidTargetPort, connectOrDialError } from '../dial-target.ts';
import { utf8Bytes } from '../encoding.ts';
import { ExactReadEof, makeExactReader } from '../exact-reader.ts';
import type { ShadowsocksProxyConfig, SsMethod } from '../proxy-config.ts';
import type { DialOptions, DialResult, DialTarget, DialedSocket } from '../types.ts';
import { type Aead, leNonce, makeAead } from './shadowsocks-aead.ts';

const METHOD_KEY_LEN: Record<SsMethod, number> = {
  'chacha20-ietf-poly1305': 32,
  'aes-256-gcm': 32,
  'aes-128-gcm': 16,
};

const TAG_LEN = 16;
const MAX_PAYLOAD = 0x3fff;

export const dialShadowsocks = async (
  config: ShadowsocksProxyConfig,
  target: DialTarget,
  options: DialOptions,
): Promise<DialResult> => {
  assertValidTargetPort(target.port, 'SS');
  assertValidTargetHost(target.host, 'SS', { maxBytes: 255 });
  const keyLen = METHOD_KEY_LEN[config.method];

  const socket = await connectOrDialError(options.socketDial, config.host, config.port, { signal: options.signal });

  try {
    return await dialShadowsocksInner(socket, config.method, config.password, keyLen, target);
  } catch (err) {
    void socket.close().catch(() => {});
    throw err;
  }
};

const dialShadowsocksInner = async (
  socket: DialedSocket,
  method: SsMethod,
  password: string,
  keyLen: number,
  target: DialTarget,
): Promise<DialResult> => {
  const masterKey = evpBytesToKey(password, keyLen);
  const aeadKind = method === 'chacha20-ietf-poly1305' ? 'chacha' : 'gcm';

  const sendSalt = randomBytes(keyLen);
  const sendSubkey = hkdf(sha1, masterKey, sendSalt, utf8Bytes('ss-subkey'), keyLen);
  const sendCipher = makeAead(aeadKind, sendSubkey);
  let sendNonce = 0n;

  // Receive subkey is derived after we read the server's salt.
  let recvCipher: Aead | null = null;
  let recvNonce = 0n;

  const addrBytes = buildSsAddress(target.host, target.port);
  const initialFrame = encryptFrame(sendCipher, addrBytes, sendNonce);
  sendNonce += 2n;
  const initialOut = concat(sendSalt, initialFrame);

  const writer = socket.writable.getWriter();
  try {
    await writer.write(initialOut);
  } finally {
    writer.releaseLock();
  }

  const reader = socket.readable.getReader();
  const readExactly = makeExactReader(reader, 'SS');
  let cancelled = false;
  let released = false;
  const releaseReader = (): void => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  const closeReader = async (reason?: unknown): Promise<void> => {
    if (released) return;
    try {
      await reader.cancel(reason);
    } catch {
      // Underlying transport may already be closed or errored.
    } finally {
      releaseReader();
    }
  };

  const ssReadable = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let readingLength = false;
      try {
        if (!recvCipher) {
          const saltBuf = await readExactly(keyLen);
          const recvSubkey = hkdf(sha1, masterKey, saltBuf, utf8Bytes('ss-subkey'), keyLen);
          recvCipher = makeAead(aeadKind, recvSubkey);
        }
        readingLength = true;
        const lenSealed = await readExactly(2 + TAG_LEN);
        readingLength = false;
        const lenPlain = recvCipher.decrypt(leNonce(recvNonce), lenSealed);
        recvNonce++;
        const payloadLen = (lenPlain[0]! << 8) | lenPlain[1]!;
        if (payloadLen === 0 || payloadLen > MAX_PAYLOAD) {
          throw new ProxyDialError(`SS: bad payload length ${payloadLen}`, 'proxy-handshake');
        }
        const payloadSealed = await readExactly(payloadLen + TAG_LEN);
        const payloadPlain = recvCipher.decrypt(leNonce(recvNonce), payloadSealed);
        recvNonce++;
        if (!cancelled) controller.enqueue(payloadPlain as Uint8Array<ArrayBuffer>);
      } catch (cause) {
        if (cancelled) return;
        if (readingLength && cause instanceof ExactReadEof && cause.received === 0) {
          releaseReader();
          controller.close();
          return;
        }
        if (cause instanceof ProxyDialError) await closeReader(cause);
        else releaseReader();
        if (!cancelled) controller.error(cause);
      }
    },
    async cancel(reason) {
      cancelled = true;
      await closeReader(reason);
    },
  });

  const ssWritable = new WritableStream<Uint8Array>({
    async write(chunk) {
      const w = socket.writable.getWriter();
      try {
        let off = 0;
        while (off < chunk.byteLength) {
          const piece = chunk.subarray(off, Math.min(off + MAX_PAYLOAD, chunk.byteLength));
          const frame = encryptFrame(sendCipher, piece, sendNonce);
          sendNonce += 2n;
          await w.write(frame);
          off += piece.byteLength;
        }
      } finally {
        w.releaseLock();
      }
    },
    async close() {
      const w = socket.writable.getWriter();
      try {
        await w.close();
      } finally {
        w.releaseLock();
      }
    },
    async abort(reason) {
      const w = socket.writable.getWriter();
      try {
        await w.abort(reason);
      } catch {
        /* underlying writable may already be closed or errored */
      } finally {
        w.releaseLock();
      }
      try { await socket.close(); } catch { /* socket already closed */ }
    },
  });

  return { readable: ssReadable, writable: ssWritable, close: () => socket.close() };
};

const encryptFrame = (cipher: Aead, payload: Uint8Array, baseNonce: bigint): Uint8Array<ArrayBuffer> => {
  const lenBytes = new Uint8Array(2);
  lenBytes[0] = (payload.byteLength >> 8) & 0xff;
  lenBytes[1] = payload.byteLength & 0xff;
  const lenSealed = cipher.encrypt(leNonce(baseNonce), lenBytes);
  const payloadSealed = cipher.encrypt(leNonce(baseNonce + 1n), payload);
  const out = new Uint8Array(lenSealed.byteLength + payloadSealed.byteLength);
  out.set(lenSealed, 0);
  out.set(payloadSealed, lenSealed.byteLength);
  return out;
};

/** Exported for tests; see header comment for the EVP_BytesToKey derivation. */
export const evpBytesToKey = (password: string, keyLen: number): Uint8Array<ArrayBuffer> => {
  const pw = utf8Bytes(password);
  const out = new Uint8Array(keyLen);
  let prev = new Uint8Array(0);
  let off = 0;
  while (off < keyLen) {
    const buf = concat(prev, pw);
    const m = md5(buf);
    const take = Math.min(m.byteLength, keyLen - off);
    out.set(m.subarray(0, take), off);
    off += take;
    prev = m;
  }
  return out;
};

/** Exported for tests. */
export const buildSsAddress = (host: string, port: number): Uint8Array<ArrayBuffer> => {
  assertValidTargetPort(port, 'SS');
  const addr = encodeAtypAddress(host, { v4: 0x01, domain: 0x03, v6: 0x04 });
  const out = new Uint8Array(addr.byteLength + 2);
  out.set(addr, 0);
  out[addr.byteLength] = (port >> 8) & 0xff;
  out[addr.byteLength + 1] = port & 0xff;
  return out;
};

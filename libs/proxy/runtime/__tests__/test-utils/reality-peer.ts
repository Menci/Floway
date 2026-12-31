import { createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, KeyObject, randomUUID, X509Certificate } from 'node:crypto';
import { duplexPair } from 'node:stream';
import tls from 'node:tls';

import 'reflect-metadata';
import { X509CertificateGenerator } from '@peculiar/x509';

import { dialReality } from '../../src/protocols/reality.ts';
import { makeFakeSocketDial } from './fake-socket-dial.ts';

// The ClientHello has exactly one key share, X25519. Read it independently
// from the wire so the test and the client share no derived session state.
// https://www.rfc-editor.org/rfc/rfc8446#section-4.2.8
const authKeyFor = (hello: Buffer, privateKey: KeyObject) => {
  const random = hello.subarray(11, 43);
  let offset = 43 + 1 + hello[43]!; // record and handshake headers, version, random, session ID
  offset += 2 + hello.readUInt16BE(offset); // cipher suites
  offset += 1 + hello[offset]!; // compression methods
  const end = offset + 2 + hello.readUInt16BE(offset);
  for (offset += 2; offset < end;) {
    const id = hello.readUInt16BE(offset);
    const size = hello.readUInt16BE(offset + 2);
    offset += 4;
    if (id === 51 && size === 38 && hello.readUInt16BE(offset + 2) === 29) {
      const x = hello.subarray(offset + 6, offset + size).toString('base64url');
      const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'X25519', x } });
      const shared = diffieHellman({ privateKey, publicKey });
      return hkdfSync('sha256', shared, random.subarray(0, 20), 'REALITY', 32);
    }
    offset += size;
  }
  throw new Error('Missing X25519 key share');
};

type Leaf = 'ECDSA' | 'Ed25519' | 'REALITY';

const createLeaf = async (kind: Leaf, hello: Buffer, privateKey: KeyObject) => {
  const algorithm = kind === 'ECDSA'
    ? { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
    : { name: 'Ed25519' };
  const keys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  if (!('privateKey' in keys)) throw new Error('Expected an asymmetric signing key pair');
  const cert = await X509CertificateGenerator.createSelfSigned({
    name: 'CN=localhost',
    signingAlgorithm: algorithm,
    keys,
  });
  const key = KeyObject.from(keys.privateKey).export({ format: 'pem', type: 'pkcs8' });
  if (kind !== 'REALITY') return { key, cert: cert.toString('pem') };

  // REALITY authenticates the leaf public key with the per-connection HMAC.
  // https://github.com/XTLS/REALITY/blob/4bb46b2afd8b/handshake_server_tls13.go#L131-L155
  const pub = await crypto.subtle.exportKey('raw', keys.publicKey);
  const tag = createHmac('sha512', authKeyFor(hello, privateKey)).update(new Uint8Array(pub)).digest();
  const der = Buffer.from(cert.rawData);
  der.set(tag, der.length - tag.length);
  return { key, cert: new X509Certificate(der).toString() };
};

// Deliver a real TLS 1.3 server flight to the dialer without opening a network socket.
export const runRealityHandshake = async (
  kind: Leaf,
  delivery: 'coalesced' | 'split',
) => {
  const fake = makeFakeSocketDial();
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const uuid = randomUUID();
  const result = dialReality({
    kind: 'reality',
    host: 'localhost',
    port: 443,
    name: 'local',
    serverName: 'localhost',
    publicKey: publicKey.export({ format: 'jwk' }).x!,
    uuid,
  }, { host: 'upstream.example', port: 443 }, { socketDial: fake.socketDial });
  const server = await fake.awaitConnect();
  const header = Buffer.from(await server.read(5));
  const hello = Buffer.concat([header, await server.read(header.readUInt16BE(3))]);
  const secureContext = tls.createSecureContext({
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
    ciphers: 'TLS_AES_128_GCM_SHA256',
    ...await createLeaf(kind, hello, privateKey),
  });
  const [wire, transport] = duplexPair();
  const peer = new tls.TLSSocket(transport, { isServer: true, secureContext });
  try {
    const flight = await new Promise<Buffer>((resolve, reject) => {
      peer.once('error', reject);
      wire.once('readable', () => resolve(wire.read()));
      wire.write(hello);
    });
    const records: Buffer[] = [];
    for (let offset = 0; offset < flight.length;) {
      const end = offset + 5 + flight.readUInt16BE(offset + 3);
      if (end > flight.length) throw new Error('Incomplete server TLS record');
      records.push(flight.subarray(offset, end));
      offset = end;
    }
    // The regression needs a separately queued Finished. With SHA-256 it
    // occupies 5 record + 4 handshake + 32 verify + 1 type + 16 tag bytes.
    const encrypted = records.filter(record => record[0] === 23);
    if (encrypted.length < 2 || encrypted.at(-1)?.length !== 58) {
      throw new Error('Expected a complete server flight with a separate Finished record');
    }
    for (const chunk of delivery === 'split' ? records : [flight]) server.respond(chunk);
    if (kind !== 'REALITY') return { result, server, uuid };
    const stream = await result;
    try {
      const request = await new Promise<Buffer>((resolve, reject) => {
        peer.once('error', reject);
        peer.once('data', resolve);
        wire.write(server.peekWritten());
      });
      return { result, server, request, uuid };
    } finally {
      await stream.readable.cancel();
    }
  } finally {
    peer.destroy();
    wire.destroy();
  }
};

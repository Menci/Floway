import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';

import {
  combinePolyHash,
  createPolyHasher,
  derivePolyHashKey,
  EMPTY_POLY_HASH_DIGEST,
  finalizePolyHashHex,
  formatPolyHashDigestHex,
  hashBytes,
  hashUtf8String,
  parsePolyHashDigestHex,
  type PolyHashDigest,
} from '../src/index.ts';

const REFERENCE_PRIME = (1n << 130n) - 5n;
const textEncoder = new TextEncoder();

const referenceSubkey = (tagText: string, secret: string | Uint8Array, domain: string): Uint8Array => {
  const secretBytes = typeof secret === 'string' ? textEncoder.encode(secret) : secret;
  const domainBytes = textEncoder.encode(domain);
  const tag = textEncoder.encode(tagText);
  const buf = new Uint8Array(tag.byteLength + 4 + domainBytes.byteLength + 4 + secretBytes.byteLength);
  const view = new DataView(buf.buffer);
  let offset = 0;
  buf.set(tag, offset);
  offset += tag.byteLength;
  view.setUint32(offset, domainBytes.byteLength, false);
  offset += 4;
  buf.set(domainBytes, offset);
  offset += domainBytes.byteLength;
  view.setUint32(offset, secretBytes.byteLength, false);
  offset += 4;
  buf.set(secretBytes, offset);
  return sha256(buf);
};

const referenceR = (secret: string | Uint8Array, domain: string): bigint => {
  const seed = referenceSubkey('floway:poly130:r:v1', secret, domain);
  let value = 0n;
  for (const b of seed) value = (value << 8n) | BigInt(b);
  return (value % (REFERENCE_PRIME - 1n)) + 1n;
};

const referenceFinalizeHex = (
  secret: string | Uint8Array,
  domain: string,
  digest: PolyHashDigest,
): string => {
  const finalizeKey = referenceSubkey('floway:poly130:f:v1', secret, domain);
  const msg = new Uint8Array(25);
  let rem = digest.hash;
  for (let i = 16; i >= 0; i--) {
    msg[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }
  const view = new DataView(msg.buffer);
  view.setUint32(17, Math.floor(digest.byteLength / 4_294_967_296), false);
  view.setUint32(21, digest.byteLength >>> 0, false);
  return bytesToHex(hmac(sha256, finalizeKey, msg));
};

const referenceHashBytes = (r: bigint, bytes: Uint8Array): PolyHashDigest => {
  let acc = 0n;
  for (const byte of bytes) {
    acc = (acc * r + BigInt(byte)) % REFERENCE_PRIME;
  }
  return { hash: acc, byteLength: bytes.byteLength };
};

const referenceModPow = (base: bigint, exp: bigint, mod: bigint): bigint => {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
};

const concatBytes = (...chunks: readonly Uint8Array[]): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const deterministicBytes = (length: number, seed: number): Uint8Array => {
  const out = new Uint8Array(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1_664_525) + 1_013_904_223) >>> 0;
    out[i] = (x >>> 24) & 0xff;
  }
  return out;
};

describe('@floway-dev/poly-hash', () => {
  it('matches naive BigInt Poly130 reference across edge lengths, extreme byte patterns, and multi-block inputs', () => {
    const secret = 'test-server-secret-0123456789abcdef';
    const domain = 'floway:test:v1';
    const key = derivePolyHashKey(secret, domain);
    const r = referenceR(secret, domain);

    expect(hashBytes(key, new Uint8Array(0))).toEqual(EMPTY_POLY_HASH_DIGEST);
    expect(hashUtf8String(key, '')).toEqual(EMPTY_POLY_HASH_DIGEST);

    const lengths = [0, 1, 2, 16, 17, 63, 64, 65, 255, 256, 257, 1023, 1024, 1025, 2048, 2500, 4099];
    for (const length of lengths) {
      const randomBuf = deterministicBytes(length, length * 31 + 7);
      expect(hashBytes(key, randomBuf)).toEqual(referenceHashBytes(r, randomBuf));

      const allFf = new Uint8Array(length).fill(0xff);
      expect(hashBytes(key, allFf)).toEqual(referenceHashBytes(r, allFf));

      const allZero = new Uint8Array(length);
      expect(hashBytes(key, allZero)).toEqual({ hash: 0n, byteLength: length });
    }
  });

  it('prevents leading-zero collisions in both PolyHashDigest and finalized hashes', () => {
    const key = derivePolyHashKey('leading-zero-secret', 'floway:test:v1');

    const empty = hashBytes(key, new Uint8Array([]));
    const oneZero = hashBytes(key, new Uint8Array([0]));
    const twoZeros = hashBytes(key, new Uint8Array([0, 0]));
    const zeroA = hashBytes(key, new Uint8Array([0, 0x61]));
    const justA = hashBytes(key, new Uint8Array([0x61]));

    expect(empty.hash).toBe(0n);
    expect(oneZero.hash).toBe(0n);
    expect(twoZeros.hash).toBe(0n);
    expect(zeroA.hash).toBe(justA.hash);

    expect(empty.byteLength).toBe(0);
    expect(oneZero.byteLength).toBe(1);
    expect(twoZeros.byteLength).toBe(2);
    expect(zeroA.byteLength).toBe(2);
    expect(justA.byteLength).toBe(1);

    const finalized = new Set([
      finalizePolyHashHex(key, empty),
      finalizePolyHashHex(key, oneZero),
      finalizePolyHashHex(key, twoZeros),
      finalizePolyHashHex(key, zeroA),
      finalizePolyHashHex(key, justA),
    ]);
    expect(finalized.size).toBe(5);
    for (const hex of finalized) {
      expect(hex).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(finalizePolyHashHex(key, zeroA)).toBe(
      referenceFinalizeHex('leading-zero-secret', 'floway:test:v1', zeroA),
    );
    expect(finalizePolyHashHex(key, empty)).toBe(
      referenceFinalizeHex('leading-zero-secret', 'floway:test:v1', empty),
    );
  });

  it('satisfies associative concatenation laws across small, multi-block, and >2^32 byteLength values', () => {
    const secret = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const domain = 'floway:combine:v1';
    const key = derivePolyHashKey(secret, domain);
    const r = referenceR(secret, domain);

    const a = deterministicBytes(13, 1);
    const b = deterministicBytes(256, 2);
    const c = deterministicBytes(777, 3);
    const d = deterministicBytes(0, 4);

    const da = hashBytes(key, a);
    const db = hashBytes(key, b);
    const dc = hashBytes(key, c);
    const dd = hashBytes(key, d);

    const full = hashBytes(key, concatBytes(a, b, c));
    expect(combinePolyHash(key, combinePolyHash(key, da, db), dc)).toEqual(full);
    expect(combinePolyHash(key, da, combinePolyHash(key, db, dc))).toEqual(full);
    expect(combinePolyHash(key, da, dd)).toEqual(da);
    expect(combinePolyHash(key, dd, da)).toEqual(da);

    // Exercise exact high-32-bit exponentiation (`2^32 + 1` and `2^53 - 2`, exercising bit 52
    // and reaching `Number.MAX_SAFE_INTEGER` total byteLength) near `p - 1`.
    const highBitLengths = [0x1_0000_0001, Number.MAX_SAFE_INTEGER - 1];
    for (const rightLen of highBitLengths) {
      const leftEdge: PolyHashDigest = { hash: REFERENCE_PRIME - 1n, byteLength: 1 };
      const rightBigLen: PolyHashDigest = { hash: REFERENCE_PRIME - 2n, byteLength: rightLen };
      const combined = combinePolyHash(key, leftEdge, rightBigLen);
      const expectedHash = (
        leftEdge.hash * referenceModPow(r, BigInt(rightBigLen.byteLength), REFERENCE_PRIME)
        + rightBigLen.hash
      ) % REFERENCE_PRIME;
      expect(combined).toEqual({
        hash: expectedHash,
        byteLength: leftEdge.byteLength + rightBigLen.byteLength,
      });
    }
    expect(
      combinePolyHash(key, EMPTY_POLY_HASH_DIGEST, { hash: 42n, byteLength: Number.MAX_SAFE_INTEGER }),
    ).toEqual({ hash: 42n, byteLength: Number.MAX_SAFE_INTEGER });
  });

  it('matches TextEncoder UTF-8 bytes identically including multi-byte chars and lone surrogates', () => {
    const key = derivePolyHashKey('utf8-secret', 'floway:utf8:v1');

    const samples = [
      '',
      'hello world',
      'a'.repeat(255),
      'a'.repeat(256),
      'a'.repeat(257),
      'a'.repeat(1024),
      'café naïve résumé',
      // Short (< 256 code units) 3-byte BMP strings exercising the inline encoder and block flush.
      '你好世界',
      '中'.repeat(100),
      '你好世界，Floway 高性能前缀哈希！'.repeat(40),
      '🚀🎉🧪🔥'.repeat(100),
      `${'x'.repeat(254)}🚀${'y'.repeat(300)}`,
      `${'x'.repeat(255)}é${'z'.repeat(512)}`,
      // Lone high surrogate at end, before ASCII, before another high surrogate, and lone low surrogate.
      '\ud800',
      '\udfff',
      'abc\ud83ddef',
      '\ud83d\ud83d\ude80',
      'prefix\udc00suffix\udbff',
      `${'a'.repeat(255)}\ud83d${'b'.repeat(256)}\udc00`,
      // Surrogate pair and lone surrogate straddling the 5,120-code-unit UTF-8 encode slice boundary.
      `${'a'.repeat(5_119)}\u{1F680}${'b'.repeat(300)}`,
      `${'a'.repeat(5_119)}\ud83d${'b'.repeat(300)}`,
      `${'a'.repeat(5_120)}\udc00${'b'.repeat(300)}`,
    ];

    for (const sample of samples) {
      const viaString = hashUtf8String(key, sample);
      const viaBytes = hashBytes(key, textEncoder.encode(sample));
      expect(viaString).toEqual(viaBytes);
    }
  });

  it('streams bytes, UTF-8 strings, and precomputed digests identically to flat hashing', () => {
    const key = derivePolyHashKey('stream-secret', 'floway:stream:v1');

    const part1 = '{"prefix":"';
    const part2 = `${'A'.repeat(600)}中文🚀${'B'.repeat(400)}`;
    const part3 = '","middle":';
    const part4Bytes = textEncoder.encode('{"nested":[1,2,3]}');
    const part5 = ',"tail":"';
    const part6 = 'C'.repeat(300);
    const part7 = '"}\n';

    const flatString = `${part1}${part2}${part3}${new TextDecoder().decode(part4Bytes)}${part5}${part6}${part7}`;
    const expected = hashUtf8String(key, flatString);

    const precomputedPart2 = hashUtf8String(key, part2);
    const precomputedPart6 = hashUtf8String(key, part6);

    const hasher = createPolyHasher(key);
    hasher.updateUtf8String(part1);
    const checkpoint1 = hasher.digest();
    expect(checkpoint1).toEqual(hashUtf8String(key, part1));

    hasher.updateDigest(precomputedPart2);
    hasher.updateUtf8String(part3);
    hasher.updateBytes(part4Bytes.subarray(0, 5));
    hasher.updateBytes(part4Bytes.subarray(5));
    hasher.updateUtf8String(part5);
    hasher.updateDigest(precomputedPart6);
    hasher.updateUtf8String(part7);

    const streamed = hasher.digest();
    expect(streamed).toEqual(expected);
    // Calling digest() repeatedly is non-destructive and idempotent.
    expect(hasher.digest()).toEqual(expected);

    // Resuming from an intermediate digest matches full streaming.
    const resumed = createPolyHasher(key, checkpoint1);
    resumed
      .updateDigest(precomputedPart2)
      .updateUtf8String(part3)
      .updateBytes(part4Bytes)
      .updateUtf8String(part5)
      .updateDigest(precomputedPart6)
      .updateUtf8String(part7);
    expect(resumed.digest()).toEqual(expected);

    // Short (< 256 code units) ASCII and 3-byte BMP chunks crossing the 1,024-byte block flush boundary.
    const shortAsciiChunk = 'a'.repeat(220);
    const inlineAsciiHasher = createPolyHasher(key);
    for (let i = 0; i < 5; i++) inlineAsciiHasher.updateUtf8String(shortAsciiChunk);
    expect(inlineAsciiHasher.digest()).toEqual(hashUtf8String(key, shortAsciiChunk.repeat(5)));

    const shortBmpChunk = '中'.repeat(200);
    expect(
      createPolyHasher(key).updateUtf8String(shortBmpChunk).updateUtf8String(shortBmpChunk).digest(),
    ).toEqual(hashUtf8String(key, `${shortBmpChunk}${shortBmpChunk}`));

    // 1-byte and 7-byte streaming splits crossing multiple 1,024-byte blocks match one-shot byte hashing.
    const payload = deterministicBytes(2_500, 99);
    const expectedPayload = hashBytes(key, payload);
    const oneByteHasher = createPolyHasher(key);
    for (let i = 0; i < payload.byteLength; i++) {
      oneByteHasher.updateBytes(payload.subarray(i, i + 1));
    }
    expect(oneByteHasher.digest()).toEqual(expectedPayload);

    const sevenByteHasher = createPolyHasher(key);
    for (let i = 0; i < payload.byteLength; i += 7) {
      sevenByteHasher.updateBytes(payload.subarray(i, Math.min(payload.byteLength, i + 7)));
    }
    expect(sevenByteHasher.digest()).toEqual(expectedPayload);

    // 1-byte / mid-codepoint UTF-8 byte splits match `hashUtf8String` via both `updateBytes` and `combinePolyHash`.
    const multiByteText = 'a中文🚀z';
    const multiByteRaw = textEncoder.encode(multiByteText);
    const expectedMultiByte = hashUtf8String(key, multiByteText);
    const splitBytesHasher = createPolyHasher(key);
    let combinedByByte = EMPTY_POLY_HASH_DIGEST;
    for (let i = 0; i < multiByteRaw.byteLength; i++) {
      const slice = multiByteRaw.subarray(i, i + 1);
      splitBytesHasher.updateBytes(slice);
      combinedByByte = combinePolyHash(key, combinedByByte, hashBytes(key, slice));
    }
    expect(splitBytesHasher.digest()).toEqual(expectedMultiByte);
    expect(combinedByByte).toEqual(expectedMultiByte);
  });

  it('isolates distinct secrets, domains, and domain/secret framing boundaries', () => {
    const key1 = derivePolyHashKey('secret-a', 'domain-1');
    const key2 = derivePolyHashKey('secret-b', 'domain-1');
    const key3 = derivePolyHashKey('secret-a', 'domain-2');
    const keyBytes = derivePolyHashKey(textEncoder.encode('secret-a'), 'domain-1');

    // Length-prefixed KDF prevents domain/secret boundary ambiguity.
    const boundaryA = derivePolyHashKey('c', 'ab');
    const boundaryB = derivePolyHashKey('bc', 'a');

    expect(hashUtf8String(key1, 'same input')).toEqual(hashUtf8String(keyBytes, 'same input'));
    expect(finalizePolyHashHex(key1, hashUtf8String(key1, 'same input')))
      .toBe(finalizePolyHashHex(keyBytes, hashUtf8String(keyBytes, 'same input')));

    expect(hashUtf8String(key1, 'same input')).not.toEqual(hashUtf8String(key2, 'same input'));
    expect(hashUtf8String(key1, 'same input')).not.toEqual(hashUtf8String(key3, 'same input'));
    expect(hashUtf8String(boundaryA, 'same input')).not.toEqual(hashUtf8String(boundaryB, 'same input'));

    // Even empty input produces distinct finalized hashes across distinct keys.
    expect(finalizePolyHashHex(key1, EMPTY_POLY_HASH_DIGEST))
      .not.toBe(finalizePolyHashHex(key2, EMPTY_POLY_HASH_DIGEST));
  });

  it('rejects empty secrets and out-of-range or inconsistent digests', () => {
    expect(() => derivePolyHashKey('', 'floway:validation:v1')).toThrow(RangeError);
    expect(() => derivePolyHashKey(new Uint8Array(0), 'floway:validation:v1')).toThrow(RangeError);

    const key = derivePolyHashKey('validation-secret', 'floway:validation:v1');

    expect(() => combinePolyHash(key, { hash: -1n, byteLength: 1 }, EMPTY_POLY_HASH_DIGEST)).toThrow(RangeError);
    expect(() => combinePolyHash(key, { hash: REFERENCE_PRIME, byteLength: 1 }, EMPTY_POLY_HASH_DIGEST)).toThrow(RangeError);
    expect(() => combinePolyHash(key, { hash: 1n, byteLength: 0 }, EMPTY_POLY_HASH_DIGEST)).toThrow(RangeError);
    expect(() => combinePolyHash(key, { hash: 1n, byteLength: -1 }, EMPTY_POLY_HASH_DIGEST)).toThrow(RangeError);
    expect(() => combinePolyHash(key, { hash: 1n, byteLength: 1.5 }, EMPTY_POLY_HASH_DIGEST)).toThrow(RangeError);
    expect(() => combinePolyHash(
      key,
      { hash: 1n, byteLength: Number.MAX_SAFE_INTEGER },
      { hash: 1n, byteLength: 1 },
    )).toThrow(RangeError);

    // Non-bigint `digest.hash` values must fail with TypeError even when paired with `EMPTY_POLY_HASH_DIGEST`.
    for (const invalidHash of [123, '0', null, undefined]) {
      const badDigest = { hash: invalidHash, byteLength: 1 } as unknown as PolyHashDigest;
      expect(() => combinePolyHash(key, EMPTY_POLY_HASH_DIGEST, badDigest)).toThrow(TypeError);
      expect(() => combinePolyHash(key, badDigest, EMPTY_POLY_HASH_DIGEST)).toThrow(TypeError);
      expect(() => createPolyHasher(key, badDigest)).toThrow(TypeError);
      expect(() => createPolyHasher(key).updateDigest(badDigest)).toThrow(TypeError);
      expect(() => finalizePolyHashHex(key, badDigest)).toThrow(TypeError);
    }
  });

  it('rejects streaming byteLength overflows atomically without mutating prior hasher state', () => {
    const key = derivePolyHashKey('overflow-secret', 'floway:overflow:v1');

    // At MAX_SAFE_INTEGER, single-byte updates throw immediately without modifying state.
    const atLimit: PolyHashDigest = { hash: 42n, byteLength: Number.MAX_SAFE_INTEGER };
    const limitHasher = createPolyHasher(key, atLimit);
    expect(() => limitHasher.updateBytes(new Uint8Array([1]))).toThrow(RangeError);
    expect(() => limitHasher.updateUtf8String('a')).toThrow(RangeError);
    expect(() => limitHasher.updateDigest({ hash: 7n, byteLength: 1 })).toThrow(RangeError);
    expect(limitHasher.digest()).toEqual(atLimit);

    // Multi-block updates that would cross MAX_SAFE_INTEGER fail atomically with zero partial-block commit,
    // including when unflushed bytes are already buffered in the hasher.
    const nearLimitBase: PolyHashDigest = { hash: 42n, byteLength: Number.MAX_SAFE_INTEGER - 2_000 };
    const nearLimitHasher = createPolyHasher(key, nearLimitBase);
    nearLimitHasher.updateBytes(new Uint8Array([0x61, 0x62]));
    const expectedNearLimit = combinePolyHash(key, nearLimitBase, hashBytes(key, new Uint8Array([0x61, 0x62])));

    expect(() => nearLimitHasher.updateBytes(new Uint8Array(2_500))).toThrow(RangeError);
    expect(() => nearLimitHasher.updateUtf8String('a'.repeat(2_500))).toThrow(RangeError);
    expect(() => nearLimitHasher.updateDigest({ hash: 7n, byteLength: 2_500 })).toThrow(RangeError);
    expect(nearLimitHasher.digest()).toEqual(expectedNearLimit);

    // Exact UTF-8 byte length boundary when `text.length * 3` exceeds remaining headroom:
    // 2 ASCII bytes fit into 2 remaining bytes, while 3 ASCII / 3-byte BMP / 4-byte astral fail atomically.
    const twoLeftBase: PolyHashDigest = { hash: 42n, byteLength: Number.MAX_SAFE_INTEGER - 2 };
    const exactFitHasher = createPolyHasher(key, twoLeftBase);
    exactFitHasher.updateUtf8String('ab');
    expect(exactFitHasher.digest()).toEqual(combinePolyHash(key, twoLeftBase, hashUtf8String(key, 'ab')));

    const twoLeftRejectHasher = createPolyHasher(key, twoLeftBase);
    expect(() => twoLeftRejectHasher.updateUtf8String('abc')).toThrow(RangeError);
    expect(() => twoLeftRejectHasher.updateUtf8String('中')).toThrow(RangeError);
    expect(() => twoLeftRejectHasher.updateUtf8String('\u{1F680}')).toThrow(RangeError);
    expect(twoLeftRejectHasher.digest()).toEqual(twoLeftBase);

    // Surrogate pair (4 bytes) vs lone surrogate (3 bytes) exact-length boundary near MAX_SAFE_INTEGER.
    const threeLeftBase: PolyHashDigest = { hash: 42n, byteLength: Number.MAX_SAFE_INTEGER - 3 };
    const surrogateBoundaryHasher = createPolyHasher(key, threeLeftBase);
    expect(() => surrogateBoundaryHasher.updateUtf8String('\u{1F680}')).toThrow(RangeError);
    expect(surrogateBoundaryHasher.digest()).toEqual(threeLeftBase);
    surrogateBoundaryHasher.updateUtf8String('\ud83d');
    expect(surrogateBoundaryHasher.digest()).toEqual(combinePolyHash(key, threeLeftBase, hashUtf8String(key, '\ud83d')));
  });

  it('round-trips valid digest hex values and rejects out-of-range or malformed encodings', () => {
    expect(formatPolyHashDigestHex(EMPTY_POLY_HASH_DIGEST)).toBe('0');
    expect(parsePolyHashDigestHex('0', 0)).toEqual(EMPTY_POLY_HASH_DIGEST);

    const maxValid: PolyHashDigest = { hash: REFERENCE_PRIME - 1n, byteLength: 42 };
    const maxHex = formatPolyHashDigestHex(maxValid);
    expect(parsePolyHashDigestHex(maxHex, 42)).toEqual(maxValid);

    expect(() => parsePolyHashDigestHex('', 1)).toThrow(RangeError);
    expect(() => parsePolyHashDigestHex('ABCDEF', 1)).toThrow(RangeError);
    expect(() => parsePolyHashDigestHex(REFERENCE_PRIME.toString(16), 1)).toThrow(RangeError);
    expect(() => parsePolyHashDigestHex('1', 0)).toThrow(RangeError);
    expect(() => parsePolyHashDigestHex('1', -1)).toThrow(RangeError);
  });
});

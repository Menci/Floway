import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import {
  LIMB_COUNT,
  limbsToCanonicalBigInt,
  mulAddFourLimbBlock,
  mulAddFourLimbFromPower,
  mulAddFromTable,
  mulLimbsByPowerEntry,
  mulTableEntries,
  packLimbsToFourLimb,
  POLY130_PRIME,
  POLY130_PRIME_MINUS_ONE,
  reduceIntoState,
  setFieldLimbsFromBigInt,
  writeBigIntToLimbs,
  type FieldLimbs,
} from './field.ts';

export { POLY130_PRIME } from './field.ts';

const BLOCK_SIZE = 256;
const UTF8_ENCODE_SLICE_CHARS = 5_120; // <= 5121 * 3 = 15,363 <= 16,384 bytes
const UTF8_ENCODE_SCRATCH = new Uint8Array(16 * 1024);
const POW2_BITS = 53;
const TWO32 = 4_294_967_296;
const MASK22_BIG = 0x3fffffn;
const FINALIZE_KEY_BYTES = 32;
const DIGEST_HASH_BYTES = 17;
const DIGEST_LENGTH_BYTES = 8;
const FINALIZE_PAYLOAD_BYTES = FINALIZE_KEY_BYTES + DIGEST_HASH_BYTES + DIGEST_LENGTH_BYTES;

const textEncoder = new TextEncoder();
const KDF_R_TAG = textEncoder.encode('floway:poly130:r:v1');
const KDF_FINALIZE_TAG = textEncoder.encode('floway:poly130:f:v1');
const ONE_SHOT_UTF8_SCRATCH = new Uint8Array(BLOCK_SIZE);
const POLY_DIGEST_HEX_PATTERN = /^([0-3][0-9a-f]{32}):(0|[1-9a-f][0-9a-f]{0,13})$/;

const POLY_HASH_KEY_INTERNAL = Symbol('floway.polyHashKey');

interface PolyHashKeyInternals {
  // Four SoA 4-limb (33, 33, 32, 32) tables where index `BLOCK_SIZE - k` stores
  // `r^k mod p` for `k = 0..BLOCK_SIZE` (index 0 is `r^256`, index 1 is `r^255`,
  // ..., index 256 is `r^0 = 1`), keeping full-block loops sequential forward.
  readonly p0: Float64Array;
  readonly p1: Float64Array;
  readonly p2: Float64Array;
  readonly p3: Float64Array;
  // Pre-unpacked 6x22-bit limbs of `r^256 mod p` for full-block folds.
  readonly r256_0: number;
  readonly r256_1: number;
  readonly r256_2: number;
  readonly r256_3: number;
  readonly r256_4: number;
  readonly r256_5: number;
  // Entry `k` stores `r^(2^k) mod p` (6x22-bit limbs) for `k = 0..52`.
  readonly pow2Powers: Float64Array;
  readonly finalizeKey: Uint8Array;
}

export interface PolyHashKey {
  readonly [POLY_HASH_KEY_INTERNAL]: PolyHashKeyInternals;
}

export interface PolyHashDigest {
  readonly hash: bigint;
  readonly byteLength: number;
}

export const EMPTY_POLY_HASH_DIGEST: PolyHashDigest = Object.freeze({
  hash: 0n,
  byteLength: 0,
});

export interface PolyHasher {
  updateBytes(bytes: Uint8Array): this;
  updateUtf8String(text: string): this;
  updateDigest(digest: PolyHashDigest): this;
  digest(): PolyHashDigest;
}

interface PolyAccumulator extends FieldLimbs {
  byteLength: number;
}

const createAccumulator = (): PolyAccumulator => ({
  h0: 0,
  h1: 0,
  h2: 0,
  h3: 0,
  h4: 0,
  h5: 0,
  byteLength: 0,
});

const assertValidDigest = (digest: PolyHashDigest): void => {
  if (digest.hash < 0n || digest.hash >= POLY130_PRIME) {
    throw new RangeError('PolyHashDigest.hash must be in [0, 2^130 - 6]');
  }
  if (!Number.isSafeInteger(digest.byteLength) || digest.byteLength < 0) {
    throw new RangeError('PolyHashDigest.byteLength must be a non-negative safe integer');
  }
  if (digest.byteLength === 0 && digest.hash !== 0n) {
    throw new RangeError('PolyHashDigest with byteLength 0 must have hash 0n');
  }
};

const addByteLength = (state: PolyAccumulator, delta: number): void => {
  const next = state.byteLength + delta;
  if (next > Number.MAX_SAFE_INTEGER) {
    throw new RangeError('PolyHash byteLength exceeds Number.MAX_SAFE_INTEGER');
  }
  state.byteLength = next;
};

const writeU32Be = (out: Uint8Array, offset: number, value: number): void => {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
};

const deriveSubkeyBytes = (
  tag: Uint8Array,
  domainBytes: Uint8Array,
  secretBytes: Uint8Array,
): Uint8Array => {
  const buf = new Uint8Array(tag.byteLength + 4 + domainBytes.byteLength + 4 + secretBytes.byteLength);
  let offset = 0;
  buf.set(tag, offset);
  offset += tag.byteLength;
  writeU32Be(buf, offset, domainBytes.byteLength);
  offset += 4;
  buf.set(domainBytes, offset);
  offset += domainBytes.byteLength;
  writeU32Be(buf, offset, secretBytes.byteLength);
  offset += 4;
  buf.set(secretBytes, offset);
  return sha256(buf);
};

const bytesToBigIntBe = (bytes: Uint8Array): bigint => {
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  return value;
};

export const derivePolyHashKey = (
  secret: string | Uint8Array,
  domain: string,
): PolyHashKey => {
  const secretBytes = typeof secret === 'string' ? textEncoder.encode(secret) : secret;
  const domainBytes = textEncoder.encode(domain);

  const rSeed = deriveSubkeyBytes(KDF_R_TAG, domainBytes, secretBytes);
  const finalizeKey = deriveSubkeyBytes(KDF_FINALIZE_TAG, domainBytes, secretBytes);

  // Reduce 256 uniform bits modulo (p - 1) and add 1 so r is uniform in [1, p - 1] (never 0).
  const r = (bytesToBigIntBe(rSeed) % POLY130_PRIME_MINUS_ONE) + 1n;

  const pow2Powers = new Float64Array(POW2_BITS * LIMB_COUNT);
  writeBigIntToLimbs(r, pow2Powers, 0);
  for (let bit = 1; bit < POW2_BITS; bit++) {
    const prevOffset = (bit - 1) * LIMB_COUNT;
    const currOffset = bit * LIMB_COUNT;
    mulTableEntries(pow2Powers, prevOffset, pow2Powers, prevOffset, pow2Powers, currOffset);
  }

  const p0 = new Float64Array(BLOCK_SIZE + 1);
  const p1 = new Float64Array(BLOCK_SIZE + 1);
  const p2 = new Float64Array(BLOCK_SIZE + 1);
  const p3 = new Float64Array(BLOCK_SIZE + 1);

  const cur: FieldLimbs = { h0: 1, h1: 0, h2: 0, h3: 0, h4: 0, h5: 0 };
  packLimbsToFourLimb(cur, p0, p1, p2, p3, BLOCK_SIZE);
  for (let power = 1; power <= BLOCK_SIZE; power++) {
    mulAddFromTable(cur, pow2Powers, 0, 0, 0, 0, 0, 0, 0);
    packLimbsToFourLimb(cur, p0, p1, p2, p3, BLOCK_SIZE - power);
  }

  return Object.freeze({
    [POLY_HASH_KEY_INTERNAL]: {
      p0,
      p1,
      p2,
      p3,
      r256_0: cur.h0,
      r256_1: cur.h1,
      r256_2: cur.h2,
      r256_3: cur.h3,
      r256_4: cur.h4,
      r256_5: cur.h5,
      pow2Powers,
      finalizeKey,
    },
  });
};

const absorbFullBlock = (
  state: PolyAccumulator,
  internals: PolyHashKeyInternals,
  bytes: Uint8Array,
  offset: number,
): void => {
  addByteLength(state, BLOCK_SIZE);
  const { p0, p1, p2, p3 } = internals;
  let v0 = 0;
  let v1 = 0;
  let v2 = 0;
  let v3 = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 4) {
    const b0 = bytes[offset + i]!;
    const b1 = bytes[offset + i + 1]!;
    const b2 = bytes[offset + i + 2]!;
    const b3 = bytes[offset + i + 3]!;
    const t0 = i + 1;
    const t1 = i + 2;
    const t2 = i + 3;
    const t3 = i + 4;
    v0 += b0 * p0[t0]! + b1 * p0[t1]! + b2 * p0[t2]! + b3 * p0[t3]!;
    v1 += b0 * p1[t0]! + b1 * p1[t1]! + b2 * p1[t2]! + b3 * p1[t3]!;
    v2 += b0 * p2[t0]! + b1 * p2[t1]! + b2 * p2[t2]! + b3 * p2[t3]!;
    v3 += b0 * p3[t0]! + b1 * p3[t1]! + b2 * p3[t2]! + b3 * p3[t3]!;
  }
  mulAddFourLimbBlock(
    state,
    internals.r256_0,
    internals.r256_1,
    internals.r256_2,
    internals.r256_3,
    internals.r256_4,
    internals.r256_5,
    v0,
    v1,
    v2,
    v3,
  );
};

const absorbPartialBlock = (
  state: PolyAccumulator,
  internals: PolyHashKeyInternals,
  bytes: Uint8Array,
  offset: number,
  length: number,
): void => {
  if (length === 0) return;
  addByteLength(state, length);
  const { p0, p1, p2, p3 } = internals;
  let v0 = 0;
  let v1 = 0;
  let v2 = 0;
  let v3 = 0;
  const tBase = BLOCK_SIZE + 1 - length;
  for (let i = 0; i < length; i++) {
    const b = bytes[offset + i]!;
    const t = tBase + i;
    v0 += b * p0[t]!;
    v1 += b * p1[t]!;
    v2 += b * p2[t]!;
    v3 += b * p3[t]!;
  }
  mulAddFourLimbFromPower(state, p0, p1, p2, p3, BLOCK_SIZE - length, v0, v1, v2, v3);
};

const pushBufferedByte = (
  state: PolyAccumulator,
  internals: PolyHashKeyInternals,
  buf: Uint8Array,
  bufLen: number,
  byte: number,
): number => {
  buf[bufLen] = byte;
  const nextLen = bufLen + 1;
  if (nextLen === BLOCK_SIZE) {
    absorbFullBlock(state, internals, buf, 0);
    return 0;
  }
  return nextLen;
};

const absorbBytesWithBuffer = (
  state: PolyAccumulator,
  internals: PolyHashKeyInternals,
  buf: Uint8Array,
  initialBufLen: number,
  bytes: Uint8Array,
): number => {
  let bufLen = initialBufLen;
  let offset = 0;
  const len = bytes.byteLength;
  if (len === 0) return bufLen;

  if (bufLen > 0) {
    const needed = BLOCK_SIZE - bufLen;
    if (len < needed) {
      buf.set(bytes, bufLen);
      return bufLen + len;
    }
    buf.set(bytes.subarray(0, needed), bufLen);
    absorbFullBlock(state, internals, buf, 0);
    bufLen = 0;
    offset = needed;
  }

  while (offset + BLOCK_SIZE <= len) {
    absorbFullBlock(state, internals, bytes, offset);
    offset += BLOCK_SIZE;
  }

  if (offset < len) {
    buf.set(bytes.subarray(offset), 0);
    bufLen = len - offset;
  }
  return bufLen;
};

// Streams WTF-16 string code units as WHATWG UTF-8 bytes (matching `TextEncoder`,
// replacing lone surrogates with U+FFFD `EF BF BD`) into `state` / `buf`.
// Short strings encode inline with zero FFI overhead; strings >= 256 code units
// stream through a reusable 16 KiB `TextEncoder.encodeInto` scratch buffer so
// multi-MB strings never allocate a full UTF-8 copy while keeping native SIMD speed.
const absorbUtf8StringIntoBuffer = (
  state: PolyAccumulator,
  internals: PolyHashKeyInternals,
  buf: Uint8Array,
  initialBufLen: number,
  text: string,
): number => {
  let bufLen = initialBufLen;
  const len = text.length;

  if (len >= BLOCK_SIZE) {
    for (let pos = 0; pos < len;) {
      let end = Math.min(len, pos + UTF8_ENCODE_SLICE_CHARS);
      if (end < len) {
        const lastCode = text.charCodeAt(end - 1);
        const nextCode = text.charCodeAt(end);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
          end += 1;
        }
      }
      const chunk = pos === 0 && end === len ? text : text.slice(pos, end);
      const { written } = textEncoder.encodeInto(chunk, UTF8_ENCODE_SCRATCH);
      if (written > 0) {
        bufLen = absorbBytesWithBuffer(state, internals, buf, bufLen, UTF8_ENCODE_SCRATCH.subarray(0, written));
      }
      pos = end;
    }
    return bufLen;
  }

  for (let pos = 0; pos < len;) {
    const c = text.charCodeAt(pos++);
    if (c < 0x80) {
      buf[bufLen++] = c;
      if (bufLen === BLOCK_SIZE) {
        absorbFullBlock(state, internals, buf, 0);
        bufLen = 0;
      }
    } else if (c < 0x800) {
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0xc0 | (c >> 6));
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (pos < len) {
        const c2 = text.charCodeAt(pos);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          pos += 1;
          const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
          bufLen = pushBufferedByte(state, internals, buf, bufLen, 0xf0 | (cp >> 18));
          bufLen = pushBufferedByte(state, internals, buf, bufLen, 0x80 | ((cp >> 12) & 0x3f));
          bufLen = pushBufferedByte(state, internals, buf, bufLen, 0x80 | ((cp >> 6) & 0x3f));
          bufLen = pushBufferedByte(state, internals, buf, bufLen, 0x80 | (cp & 0x3f));
          continue;
        }
      }
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0xef);
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0xbf);
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0xbd);
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0xef);
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0xbf);
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0xbd);
    } else {
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0xe0 | (c >> 12));
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0x80 | ((c >> 6) & 0x3f));
      bufLen = pushBufferedByte(state, internals, buf, bufLen, 0x80 | (c & 0x3f));
    }
  }

  return bufLen;
};

const combineDigestIntoState = (
  state: PolyAccumulator,
  internals: PolyHashKeyInternals,
  right: PolyHashDigest,
): void => {
  assertValidDigest(right);
  if (right.byteLength === 0) return;

  addByteLength(state, right.byteLength);

  const r0 = Number(right.hash & MASK22_BIG);
  const r1 = Number((right.hash >> 22n) & MASK22_BIG);
  const r2 = Number((right.hash >> 44n) & MASK22_BIG);
  const r3 = Number((right.hash >> 66n) & MASK22_BIG);
  const r4 = Number((right.hash >> 88n) & MASK22_BIG);
  const r5 = Number(right.hash >> 110n);

  if (
    state.h0 === 0
    && state.h1 === 0
    && state.h2 === 0
    && state.h3 === 0
    && state.h4 === 0
    && state.h5 === 0
  ) {
    state.h0 = r0;
    state.h1 = r1;
    state.h2 = r2;
    state.h3 = r3;
    state.h4 = r4;
    state.h5 = r5;
    return;
  }

  if (right.byteLength <= BLOCK_SIZE) {
    mulLimbsByPowerEntry(
      state,
      internals.p0,
      internals.p1,
      internals.p2,
      internals.p3,
      BLOCK_SIZE - right.byteLength,
      r0,
      r1,
      r2,
      r3,
      r4,
      r5,
    );
    return;
  }

  const pow2 = internals.pow2Powers;
  let lo = right.byteLength >>> 0;
  let hi = Math.floor(right.byteLength / TWO32);
  let bit = 0;
  while (lo !== 0) {
    if ((lo & 1) !== 0) {
      mulAddFromTable(state, pow2, bit * LIMB_COUNT, 0, 0, 0, 0, 0, 0);
    }
    lo >>>= 1;
    bit += 1;
  }
  if (hi !== 0) {
    bit = 32;
    while (hi !== 0) {
      if ((hi & 1) !== 0) {
        mulAddFromTable(state, pow2, bit * LIMB_COUNT, 0, 0, 0, 0, 0, 0);
      }
      hi >>>= 1;
      bit += 1;
    }
  }
  reduceIntoState(
    state,
    state.h0 + r0,
    state.h1 + r1,
    state.h2 + r2,
    state.h3 + r3,
    state.h4 + r4,
    state.h5 + r5,
  );
};

export const hashBytes = (key: PolyHashKey, bytes: Uint8Array): PolyHashDigest => {
  if (bytes.byteLength === 0) return EMPTY_POLY_HASH_DIGEST;
  const internals = key[POLY_HASH_KEY_INTERNAL];
  const state = createAccumulator();
  let offset = 0;
  const fullEnd = bytes.byteLength - (bytes.byteLength % BLOCK_SIZE);
  while (offset < fullEnd) {
    absorbFullBlock(state, internals, bytes, offset);
    offset += BLOCK_SIZE;
  }
  if (offset < bytes.byteLength) {
    absorbPartialBlock(state, internals, bytes, offset, bytes.byteLength - offset);
  }
  return {
    hash: limbsToCanonicalBigInt(state),
    byteLength: state.byteLength,
  };
};

export const hashUtf8String = (key: PolyHashKey, text: string): PolyHashDigest => {
  if (text.length === 0) return EMPTY_POLY_HASH_DIGEST;
  const internals = key[POLY_HASH_KEY_INTERNAL];
  const state = createAccumulator();
  const rem = absorbUtf8StringIntoBuffer(state, internals, ONE_SHOT_UTF8_SCRATCH, 0, text);
  if (rem > 0) {
    absorbPartialBlock(state, internals, ONE_SHOT_UTF8_SCRATCH, 0, rem);
  }
  return {
    hash: limbsToCanonicalBigInt(state),
    byteLength: state.byteLength,
  };
};

export const combinePolyHash = (
  key: PolyHashKey,
  left: PolyHashDigest,
  right: PolyHashDigest,
): PolyHashDigest => {
  assertValidDigest(left);
  assertValidDigest(right);
  if (left.byteLength === 0) return { hash: right.hash, byteLength: right.byteLength };
  if (right.byteLength === 0) return { hash: left.hash, byteLength: left.byteLength };

  const state = createAccumulator();
  setFieldLimbsFromBigInt(state, left.hash);
  state.byteLength = left.byteLength;
  combineDigestIntoState(state, key[POLY_HASH_KEY_INTERNAL], right);
  return {
    hash: limbsToCanonicalBigInt(state),
    byteLength: state.byteLength,
  };
};

export const createPolyHasher = (
  key: PolyHashKey,
  initialDigest?: PolyHashDigest,
): PolyHasher => {
  const internals = key[POLY_HASH_KEY_INTERNAL];
  const state = createAccumulator();
  if (initialDigest !== undefined) {
    assertValidDigest(initialDigest);
    setFieldLimbsFromBigInt(state, initialDigest.hash);
    state.byteLength = initialDigest.byteLength;
  }

  const buf = new Uint8Array(BLOCK_SIZE);
  let bufLen = 0;

  const flushBuffer = (): void => {
    if (bufLen > 0) {
      absorbPartialBlock(state, internals, buf, 0, bufLen);
      bufLen = 0;
    }
  };

  const hasher: PolyHasher = {
    updateBytes(bytes: Uint8Array) {
      bufLen = absorbBytesWithBuffer(state, internals, buf, bufLen, bytes);
      return hasher;
    },

    updateUtf8String(text: string) {
      if (text.length === 0) return hasher;
      bufLen = absorbUtf8StringIntoBuffer(state, internals, buf, bufLen, text);
      return hasher;
    },

    updateDigest(digest: PolyHashDigest) {
      assertValidDigest(digest);
      if (digest.byteLength === 0) return hasher;
      flushBuffer();
      combineDigestIntoState(state, internals, digest);
      return hasher;
    },

    digest(): PolyHashDigest {
      flushBuffer();
      return {
        hash: limbsToCanonicalBigInt(state),
        byteLength: state.byteLength,
      };
    },
  };

  return hasher;
};

// Carter-Wegman finalization binds both the 130-bit polynomial value and the
// 64-bit byteLength under a domain-separated key via SHA-256 so leading zero
// bytes never collide and observed outputs never leak the polynomial key `r`.
export const finalizePolyHashBytes = (
  key: PolyHashKey,
  digest: PolyHashDigest,
): Uint8Array => {
  assertValidDigest(digest);
  const buf = new Uint8Array(FINALIZE_PAYLOAD_BYTES);
  buf.set(key[POLY_HASH_KEY_INTERNAL].finalizeKey, 0);

  let rem = digest.hash;
  for (let i = FINALIZE_KEY_BYTES + DIGEST_HASH_BYTES - 1; i >= FINALIZE_KEY_BYTES; i--) {
    buf[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }

  const lenOffset = FINALIZE_KEY_BYTES + DIGEST_HASH_BYTES;
  const lenHi = Math.floor(digest.byteLength / TWO32);
  const lenLo = digest.byteLength >>> 0;
  writeU32Be(buf, lenOffset, lenHi);
  writeU32Be(buf, lenOffset + 4, lenLo);

  return sha256(buf);
};

export const finalizePolyHashHex = (
  key: PolyHashKey,
  digest: PolyHashDigest,
): string => bytesToHex(finalizePolyHashBytes(key, digest));

export const encodePolyHashDigestHex = (digest: PolyHashDigest): string => {
  assertValidDigest(digest);
  return `${digest.hash.toString(16).padStart(33, '0')}:${digest.byteLength.toString(16)}`;
};

export const decodePolyHashDigestHex = (encoded: string): PolyHashDigest => {
  const match = POLY_DIGEST_HEX_PATTERN.exec(encoded);
  if (match === null) {
    throw new TypeError(`Invalid PolyHashDigest encoding: "${encoded}"`);
  }
  const digest: PolyHashDigest = {
    hash: BigInt(`0x${match[1]!}`),
    byteLength: Number.parseInt(match[2]!, 16),
  };
  assertValidDigest(digest);
  return digest;
};

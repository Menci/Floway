// Keyed byte-level associative polynomial hash over the prime field
// GF(2^130 - 5), paired with Wegman-Carter HMAC-SHA-256 PRF finalization.
//
// Each 1024-byte block accumulates `sum b_i * r^(len - 1 - i)` in four
// unsigned float64 limbs (33 + 33 + 32 + 32 = 130 bits), keeping every sum
// <= 1024 * 255 * (2^33 - 1) < 2^51 << 2^53 (exact in IEEE 754 float64),
// followed by one native BigInt reduction modulo `p = 2^130 - 5`.
//
// Inner polynomial evaluation binds distinct equal-length messages of length L
// with collision probability <= (L - 1) * ceil(2^256 / (p - 1)) / 2^256;
// finalization binds `byteLength` alongside the 130-bit polynomial value under
// HMAC-SHA-256 so leading-zero-padded messages are distinct and raw polynomial
// values (and `r`) remain hidden behind a keyed PRF.
//
// References:
// - Bernstein (2005), prime field `2^130 - 5`: https://cr.yp.to/mac.html
// - RFC 2104, HMAC-SHA-256 keyed PRF finalization:
//   https://datatracker.ietf.org/doc/html/rfc2104
// - RFC 8439 §2.5 (byte-level polynomial evaluation for associative
//   concatenation rather than 16-byte block framing):
//   https://datatracker.ietf.org/doc/html/rfc8439#section-2.5

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const POLY130_PRIME = (1n << 130n) - 5n;
const POLY130_PRIME_MINUS_ONE = POLY130_PRIME - 1n;

const BLOCK_SIZE = 1024;
const INLINE_UTF8_THRESHOLD = 256;
const UTF8_ENCODE_SLICE_CHARS = 5_120; // <= 5121 * 3 = 15,363 <= 16,384 bytes
const UTF8_ENCODE_SCRATCH = new Uint8Array(16 * 1024);
const ONE_SHOT_UTF8_SCRATCH = new Uint8Array(BLOCK_SIZE);
const POW2_BITS = 53;
const TWO32 = 4_294_967_296;
const MASK33_BIG = (1n << 33n) - 1n;
const MASK32_BIG = (1n << 32n) - 1n;
const DIGEST_HASH_BYTES = 17;
const DIGEST_LENGTH_BYTES = 8;
const FINALIZE_MESSAGE_BYTES = DIGEST_HASH_BYTES + DIGEST_LENGTH_BYTES;

const textEncoder = new TextEncoder();
const KDF_R_TAG = textEncoder.encode('floway:poly130:r:v1');
const KDF_FINALIZE_TAG = textEncoder.encode('floway:poly130:f:v1');

const POLY_HASH_KEY_INTERNAL = Symbol('floway.polyHashKey');

interface PolyHashKeyInternals {
  // Four SoA 4-limb (33, 33, 32, 32) tables where index `BLOCK_SIZE - k` stores
  // `r^k mod p` for `k = 0..BLOCK_SIZE` (index 0 is `r^1024`, index 1 is `r^1023`,
  // ..., index 1024 is `r^0 = 1`), keeping block loops sequential forward.
  readonly p0: Float64Array;
  readonly p1: Float64Array;
  readonly p2: Float64Array;
  readonly p3: Float64Array;
  // `rPowers[k] = r^k mod p` for `k = 0..BLOCK_SIZE`.
  readonly rPowers: readonly bigint[];
  // `pow2Powers[k] = r^(2^k) mod p` for `k = 0..52`, covering every JS safe integer byteLength.
  readonly pow2Powers: readonly bigint[];
  readonly finalizeKey: Uint8Array;
}

export interface PolyHashKey {
  readonly [POLY_HASH_KEY_INTERNAL]: PolyHashKeyInternals;
}

// Trusted internal intermediate polynomial state bound to the `PolyHashKey`
// that produced it (for example, `H([1, 0]) = r`). Combine digests only under
// the same key, and expose hashes externally only through `finalizePolyHashHex`.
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
  // Encodes `text` as a standalone JS string via WHATWG UTF-8 (matching
  // `TextEncoder`); callers must not split a UTF-16 surrogate pair across
  // consecutive calls.
  updateUtf8String(text: string): this;
  // Combines a precomputed `PolyHashDigest` produced with the same `PolyHashKey`.
  updateDigest(digest: PolyHashDigest): this;
  digest(): PolyHashDigest;
}

interface PolyAccumulator {
  hash: bigint;
  byteLength: number;
}

const createAccumulator = (): PolyAccumulator => ({
  hash: 0n,
  byteLength: 0,
});

const assertValidDigest = (digest: PolyHashDigest): void => {
  if (typeof digest.hash !== 'bigint') {
    throw new TypeError('PolyHashDigest.hash must be a bigint');
  }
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

const assertSafeByteLengthAddition = (currentByteLength: number, delta: number): void => {
  if (delta > Number.MAX_SAFE_INTEGER - currentByteLength) {
    throw new RangeError('PolyHash byteLength exceeds Number.MAX_SAFE_INTEGER');
  }
};

const addByteLength = (state: PolyAccumulator, delta: number): void => {
  assertSafeByteLengthAddition(state.byteLength, delta);
  state.byteLength += delta;
};

const exactUtf8ByteLength = (text: string): number => {
  let total = 0;
  const len = text.length;
  for (let pos = 0; pos < len;) {
    const c = text.charCodeAt(pos++);
    if (c < 0x80) {
      total += 1;
    } else if (c < 0x800) {
      total += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (pos < len) {
        const c2 = text.charCodeAt(pos);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          pos += 1;
          total += 4;
          continue;
        }
      }
      total += 3;
    } else {
      total += 3;
    }
  }
  return total;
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
  if (secretBytes.byteLength === 0) {
    throw new RangeError('PolyHash secret must not be empty');
  }
  const domainBytes = textEncoder.encode(domain);

  const rSeed = deriveSubkeyBytes(KDF_R_TAG, domainBytes, secretBytes);
  const finalizeKey = deriveSubkeyBytes(KDF_FINALIZE_TAG, domainBytes, secretBytes);

  // Reduce 256 bits modulo (p - 1) and add 1 so r is nearly uniform in [1, p - 1] (never 0; bias < 2^-126).
  const r = (bytesToBigIntBe(rSeed) % POLY130_PRIME_MINUS_ONE) + 1n;

  const p0 = new Float64Array(BLOCK_SIZE + 1);
  const p1 = new Float64Array(BLOCK_SIZE + 1);
  const p2 = new Float64Array(BLOCK_SIZE + 1);
  const p3 = new Float64Array(BLOCK_SIZE + 1);
  const rPowers = new Array<bigint>(BLOCK_SIZE + 1);

  let cur = 1n;
  for (let power = 0; power <= BLOCK_SIZE; power++) {
    rPowers[power] = cur;
    const tableIndex = BLOCK_SIZE - power;
    p0[tableIndex] = Number(cur & MASK33_BIG);
    p1[tableIndex] = Number((cur >> 33n) & MASK33_BIG);
    p2[tableIndex] = Number((cur >> 66n) & MASK32_BIG);
    p3[tableIndex] = Number(cur >> 98n);
    if (power < BLOCK_SIZE) {
      cur = (cur * r) % POLY130_PRIME;
    }
  }

  const pow2Powers = new Array<bigint>(POW2_BITS);
  let sq = r;
  for (let bit = 0; bit < POW2_BITS; bit++) {
    pow2Powers[bit] = sq;
    if (bit + 1 < POW2_BITS) {
      sq = (sq * sq) % POLY130_PRIME;
    }
  }

  return Object.freeze({
    [POLY_HASH_KEY_INTERNAL]: {
      p0,
      p1,
      p2,
      p3,
      rPowers,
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
  const block = BigInt(v0) + (BigInt(v1) << 33n) + (BigInt(v2) << 66n) + (BigInt(v3) << 98n);
  state.hash = (state.hash * internals.rPowers[BLOCK_SIZE]! + block) % POLY130_PRIME;
};

const absorbPartialBlock = (
  state: PolyAccumulator,
  internals: PolyHashKeyInternals,
  bytes: Uint8Array,
  offset: number,
  length: number,
): void => {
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
  const block = BigInt(v0) + (BigInt(v1) << 33n) + (BigInt(v2) << 66n) + (BigInt(v3) << 98n);
  state.hash = (state.hash * internals.rPowers[length]! + block) % POLY130_PRIME;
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
// Short strings (< 256 code units) encode inline with zero FFI overhead; longer
// strings stream through a reusable 16 KiB `TextEncoder.encodeInto` scratch
// buffer wiped after each slice so no plaintext tail lingers across requests.
const absorbUtf8StringIntoBuffer = (
  state: PolyAccumulator,
  internals: PolyHashKeyInternals,
  buf: Uint8Array,
  initialBufLen: number,
  text: string,
): number => {
  let bufLen = initialBufLen;
  const len = text.length;

  if (len >= INLINE_UTF8_THRESHOLD) {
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
        try {
          bufLen = absorbBytesWithBuffer(state, internals, buf, bufLen, UTF8_ENCODE_SCRATCH.subarray(0, written));
        } finally {
          UTF8_ENCODE_SCRATCH.fill(0, 0, written);
        }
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
  addByteLength(state, right.byteLength);

  if (state.hash === 0n) {
    state.hash = right.hash;
    return;
  }

  let shift: bigint;
  if (right.byteLength <= BLOCK_SIZE) {
    shift = internals.rPowers[right.byteLength]!;
  } else {
    shift = 1n;
    const pow2 = internals.pow2Powers;
    let lo = right.byteLength >>> 0;
    let hi = Math.floor(right.byteLength / TWO32);
    let bit = 0;
    while (lo !== 0) {
      if ((lo & 1) !== 0) {
        shift = (shift * pow2[bit]!) % POLY130_PRIME;
      }
      lo >>>= 1;
      bit += 1;
    }
    if (hi !== 0) {
      bit = 32;
      while (hi !== 0) {
        if ((hi & 1) !== 0) {
          shift = (shift * pow2[bit]!) % POLY130_PRIME;
        }
        hi >>>= 1;
        bit += 1;
      }
    }
  }

  state.hash = (state.hash * shift + right.hash) % POLY130_PRIME;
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
    hash: state.hash,
    byteLength: state.byteLength,
  };
};

export const hashUtf8String = (key: PolyHashKey, text: string): PolyHashDigest => {
  if (text.length === 0) return EMPTY_POLY_HASH_DIGEST;
  const internals = key[POLY_HASH_KEY_INTERNAL];
  const state = createAccumulator();
  let rem = 0;
  const wipeFullScratch = text.length >= INLINE_UTF8_THRESHOLD;
  try {
    rem = absorbUtf8StringIntoBuffer(state, internals, ONE_SHOT_UTF8_SCRATCH, 0, text);
    if (rem > 0) {
      absorbPartialBlock(state, internals, ONE_SHOT_UTF8_SCRATCH, 0, rem);
    }
  } finally {
    ONE_SHOT_UTF8_SCRATCH.fill(0, 0, wipeFullScratch ? BLOCK_SIZE : rem);
  }
  return {
    hash: state.hash,
    byteLength: state.byteLength,
  };
};

// Combines two trusted `PolyHashDigest` values produced under the same `key`.
export const combinePolyHash = (
  key: PolyHashKey,
  left: PolyHashDigest,
  right: PolyHashDigest,
): PolyHashDigest => {
  assertValidDigest(left);
  assertValidDigest(right);
  if (left.byteLength === 0) return { hash: right.hash, byteLength: right.byteLength };
  if (right.byteLength === 0) return { hash: left.hash, byteLength: left.byteLength };

  const state: PolyAccumulator = {
    hash: left.hash,
    byteLength: left.byteLength,
  };
  combineDigestIntoState(state, key[POLY_HASH_KEY_INTERNAL], right);
  return {
    hash: state.hash,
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
    state.hash = initialDigest.hash;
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
      if (bytes.byteLength === 0) return hasher;
      assertSafeByteLengthAddition(state.byteLength + bufLen, bytes.byteLength);
      bufLen = absorbBytesWithBuffer(state, internals, buf, bufLen, bytes);
      return hasher;
    },

    updateUtf8String(text: string) {
      if (text.length === 0) return hasher;
      const logicalLength = state.byteLength + bufLen;
      if (text.length * 3 > Number.MAX_SAFE_INTEGER - logicalLength) {
        assertSafeByteLengthAddition(logicalLength, exactUtf8ByteLength(text));
      }
      bufLen = absorbUtf8StringIntoBuffer(state, internals, buf, bufLen, text);
      return hasher;
    },

    updateDigest(digest: PolyHashDigest) {
      assertValidDigest(digest);
      if (digest.byteLength === 0) return hasher;
      assertSafeByteLengthAddition(state.byteLength + bufLen, digest.byteLength);
      flushBuffer();
      combineDigestIntoState(state, internals, digest);
      return hasher;
    },

    digest(): PolyHashDigest {
      flushBuffer();
      return {
        hash: state.hash,
        byteLength: state.byteLength,
      };
    },
  };

  return hasher;
};

// Wegman-Carter hash-then-PRF finalization via HMAC-SHA-256 (RFC 2104):
// binding `byteLength` alongside the 130-bit polynomial value distinguishes
// leading-zero-padded messages, and HMAC-SHA-256 hides the raw polynomial
// value and secret `r` behind a keyed PRF.
const finalizePolyHashBytes = (
  key: PolyHashKey,
  digest: PolyHashDigest,
): Uint8Array => {
  assertValidDigest(digest);
  const msg = new Uint8Array(FINALIZE_MESSAGE_BYTES);

  let rem = digest.hash;
  for (let i = DIGEST_HASH_BYTES - 1; i >= 0; i--) {
    msg[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }

  const lenHi = Math.floor(digest.byteLength / TWO32);
  const lenLo = digest.byteLength >>> 0;
  writeU32Be(msg, DIGEST_HASH_BYTES, lenHi);
  writeU32Be(msg, DIGEST_HASH_BYTES + 4, lenLo);

  return hmac(sha256, key[POLY_HASH_KEY_INTERNAL].finalizeKey, msg);
};

// Finalizes a `PolyHashDigest` produced under `key` via HMAC-SHA-256 so raw
// polynomial values (and `r`) are never exposed externally.
export const finalizePolyHashHex = (
  key: PolyHashKey,
  digest: PolyHashDigest,
): string => bytesToHex(finalizePolyHashBytes(key, digest));

const POLY_HASH_HEX_PATTERN = /^[0-9a-f]{1,33}$/;

export const formatPolyHashDigestHex = (digest: PolyHashDigest): string => {
  assertValidDigest(digest);
  return digest.hash.toString(16);
};

export const parsePolyHashDigestHex = (hex: string, byteLength: number): PolyHashDigest => {
  if (typeof hex !== 'string' || !POLY_HASH_HEX_PATTERN.test(hex)) {
    throw new RangeError('PolyHash digest hex must be 1 to 33 lowercase hex characters');
  }
  const digest: PolyHashDigest = {
    hash: BigInt(`0x${hex}`),
    byteLength,
  };
  assertValidDigest(digest);
  return digest;
};

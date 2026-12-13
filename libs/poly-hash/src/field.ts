// Prime field GF(2^130 - 5) arithmetic in 6x22-bit IEEE 754 float64 limbs,
// paired with 4-limb (33+33+32+32 = 130-bit) block accumulation.
//
// In 6x22-bit form: x = sum_{j=0..5} x_j * 2^(22*j), with 0 <= x_0..x_4 < 2^22
// and 0 <= x_5 < 2^20 (0 <= x < 2^130). Because 2^132 = 4 * 2^130 === 20 (mod p),
// every partial product stays below 102 * 2^44 < 2^51, well within float64's
// 53-bit exact integer range.
//
// In 4-limb block form: x = p0 + p1*2^33 + p2*2^66 + p3*2^98 with
// 0 <= p0, p1 < 2^33 and 0 <= p2, p3 < 2^32. Summing 256 bytes keeps each
// accumulator <= 256 * 255 * (2^33 - 1) < 2^49 << 2^53 (exact in float64)
// while cutting inner-loop multiply-adds by 33% (4 vs 6 per byte).

export const POLY130_PRIME = (1n << 130n) - 5n;
export const POLY130_PRIME_MINUS_ONE = POLY130_PRIME - 1n;

export const LIMB_COUNT = 6;

const LIMB_BITS = 22;
const TOP_LIMB_BITS = 20;
const TWO11 = 2_048;
const INV11 = 1 / TWO11;
const TWO22 = 4_194_304;
const INV22 = 1 / TWO22;
const MASK22 = TWO22 - 1;
const TWO20 = 1_048_576;
const INV20 = 1 / TWO20;
const MASK20 = TWO20 - 1;
const TWO32 = 4_294_967_296;
const INV32 = 1 / TWO32;
const TWO33 = 8_589_934_592;
const INV33 = 1 / TWO33;
const MASK22_BIG = 0x3fffffn;
const WRAP_FACTOR = 20;
const FOLD_FACTOR = 5;

export interface FieldLimbs {
  h0: number;
  h1: number;
  h2: number;
  h3: number;
  h4: number;
  h5: number;
}

export const writeBigIntToLimbs = (value: bigint, out: Float64Array, offset: number): void => {
  out[offset] = Number(value & MASK22_BIG);
  out[offset + 1] = Number((value >> 22n) & MASK22_BIG);
  out[offset + 2] = Number((value >> 44n) & MASK22_BIG);
  out[offset + 3] = Number((value >> 66n) & MASK22_BIG);
  out[offset + 4] = Number((value >> 88n) & MASK22_BIG);
  out[offset + 5] = Number(value >> 110n);
};

export const setFieldLimbsFromBigInt = (state: FieldLimbs, value: bigint): void => {
  state.h0 = Number(value & MASK22_BIG);
  state.h1 = Number((value >> 22n) & MASK22_BIG);
  state.h2 = Number((value >> 44n) & MASK22_BIG);
  state.h3 = Number((value >> 66n) & MASK22_BIG);
  state.h4 = Number((value >> 88n) & MASK22_BIG);
  state.h5 = Number(value >> 110n);
};

export const limbsToCanonicalBigInt = (state: FieldLimbs): bigint => {
  let value = BigInt(state.h0)
    | (BigInt(state.h1) << 22n)
    | (BigInt(state.h2) << 44n)
    | (BigInt(state.h3) << 66n)
    | (BigInt(state.h4) << 88n)
    | (BigInt(state.h5) << 110n);
  if (value >= POLY130_PRIME) value -= POLY130_PRIME;
  return value;
};

// Packs canonical 6x22-bit limbs into 4-limb (33, 33, 32, 32) SoA block tables.
export const packLimbsToFourLimb = (
  state: FieldLimbs,
  p0: Float64Array,
  p1: Float64Array,
  p2: Float64Array,
  p3: Float64Array,
  index: number,
): void => {
  p0[index] = state.h0 + (state.h1 & 0x7ff) * TWO22;
  p1[index] = (state.h1 >>> 11) + state.h2 * TWO11;
  p2[index] = state.h3 + (state.h4 & 0x3ff) * TWO22;
  p3[index] = (state.h4 >>> 10) + state.h5 * 4096;
};

// Reduces non-negative float64 limb sums (< 2^52, c5 < 2^47) into canonical
// limb bounds: 0 <= h0..h4 < 2^22 and 0 <= h5 < 2^20 (total value < 2^130).
export const reduceIntoState = (
  state: FieldLimbs,
  c0: number,
  c1: number,
  c2: number,
  c3: number,
  c4: number,
  c5: number,
): void => {
  let q = Math.floor(c0 * INV22);
  c0 -= q * TWO22;
  c1 += q;

  q = Math.floor(c1 * INV22);
  c1 -= q * TWO22;
  c2 += q;

  q = Math.floor(c2 * INV22);
  c2 -= q * TWO22;
  c3 += q;

  q = Math.floor(c3 * INV22);
  c3 -= q * TWO22;
  c4 += q;

  q = Math.floor(c4 * INV22);
  c4 -= q * TWO22;
  c5 += q;

  // Fold bits >= 2^130 back into c0 using 2^130 === 5 (mod 2^130 - 5).
  q = Math.floor(c5 * INV20);
  c5 -= q * TWO20;
  c0 += q * FOLD_FACTOR;

  // After folding, c0 < 2^29 so unsigned 32-bit shifts/masks are exact.
  q = c0 >>> LIMB_BITS;
  c0 &= MASK22;
  c1 += q;

  q = c1 >>> LIMB_BITS;
  c1 &= MASK22;
  c2 += q;

  q = c2 >>> LIMB_BITS;
  c2 &= MASK22;
  c3 += q;

  q = c3 >>> LIMB_BITS;
  c3 &= MASK22;
  c4 += q;

  q = c4 >>> LIMB_BITS;
  c4 &= MASK22;
  c5 += q;

  // If carrying pushed c5 to 2^20, c2..c5 wrapped to 0 and c1 <= 511, so
  // folding one final 5 into c0 carries at most 1 into c1 without overflowing.
  q = c5 >>> TOP_LIMB_BITS;
  c5 &= MASK20;
  c0 += q * FOLD_FACTOR;

  q = c0 >>> LIMB_BITS;
  c0 &= MASK22;
  c1 += q;

  state.h0 = c0;
  state.h1 = c1;
  state.h2 = c2;
  state.h3 = c3;
  state.h4 = c4;
  state.h5 = c5;
};

// Computes `state = (state * b + u) mod (2^130 - 5)` in 6x22-bit limbs.
export const mulAddLimbs = (
  state: FieldLimbs,
  b0: number,
  b1: number,
  b2: number,
  b3: number,
  b4: number,
  b5: number,
  u0: number,
  u1: number,
  u2: number,
  u3: number,
  u4: number,
  u5: number,
): void => {
  const a0 = state.h0;
  const a1 = state.h1;
  const a2 = state.h2;
  const a3 = state.h3;
  const a4 = state.h4;
  const a5 = state.h5;

  const b1x20 = b1 * WRAP_FACTOR;
  const b2x20 = b2 * WRAP_FACTOR;
  const b3x20 = b3 * WRAP_FACTOR;
  const b4x20 = b4 * WRAP_FACTOR;
  const b5x20 = b5 * WRAP_FACTOR;

  const c0 = u0 + a0 * b0 + a1 * b5x20 + a2 * b4x20 + a3 * b3x20 + a4 * b2x20 + a5 * b1x20;
  const c1 = u1 + a0 * b1 + a1 * b0 + a2 * b5x20 + a3 * b4x20 + a4 * b3x20 + a5 * b2x20;
  const c2 = u2 + a0 * b2 + a1 * b1 + a2 * b0 + a3 * b5x20 + a4 * b4x20 + a5 * b3x20;
  const c3 = u3 + a0 * b3 + a1 * b2 + a2 * b1 + a3 * b0 + a4 * b5x20 + a5 * b4x20;
  const c4 = u4 + a0 * b4 + a1 * b3 + a2 * b2 + a3 * b1 + a4 * b0 + a5 * b5x20;
  const c5 = u5 + a0 * b5 + a1 * b4 + a2 * b3 + a3 * b2 + a4 * b1 + a5 * b0;

  reduceIntoState(state, c0, c1, c2, c3, c4, c5);
};

// Reduces a 4-limb (33, 33, 32, 32) block sum (each < 2^49) and folds
// `state = (state * b + v) mod (2^130 - 5)` in one pass.
export const mulAddFourLimbBlock = (
  state: FieldLimbs,
  b0: number,
  b1: number,
  b2: number,
  b3: number,
  b4: number,
  b5: number,
  v0: number,
  v1: number,
  v2: number,
  v3: number,
): void => {
  let q = Math.floor(v0 * INV33);
  v0 -= q * TWO33;
  v1 += q;

  q = Math.floor(v1 * INV33);
  v1 -= q * TWO33;
  v2 += q;

  q = Math.floor(v2 * INV32);
  v2 -= q * TWO32;
  v3 += q;

  q = Math.floor(v3 * INV32);
  v3 -= q * TWO32;
  v0 += q * FOLD_FACTOR;

  // Unpack (v0: 0..33+, v1: 33..65, v2: 66..97, v3: 98..129) into 6x22-bit offsets.
  const v0Hi = Math.floor(v0 * INV22);
  const u0 = v0 - v0Hi * TWO22;
  const v1Hi = Math.floor(v1 * INV11);
  const v1Lo = v1 - v1Hi * TWO11;
  const u1 = v0Hi + v1Lo * TWO11;
  const u2 = v1Hi;
  const u3 = v2 & MASK22;
  const u4 = (v2 >>> 22) + ((v3 & 0xfff) << 10);
  const u5 = v3 >>> 12;

  mulAddLimbs(state, b0, b1, b2, b3, b4, b5, u0, u1, u2, u3, u4, u5);
};

export const mulAddFromTable = (
  state: FieldLimbs,
  table: Float64Array,
  powerOffset: number,
  u0: number,
  u1: number,
  u2: number,
  u3: number,
  u4: number,
  u5: number,
): void => {
  mulAddLimbs(
    state,
    table[powerOffset]!,
    table[powerOffset + 1]!,
    table[powerOffset + 2]!,
    table[powerOffset + 3]!,
    table[powerOffset + 4]!,
    table[powerOffset + 5]!,
    u0,
    u1,
    u2,
    u3,
    u4,
    u5,
  );
};

// Unpacks a 4-limb (33, 33, 32, 32) power entry and multiplies+adds `v` into `state`.
export const mulAddFourLimbFromPower = (
  state: FieldLimbs,
  p0: Float64Array,
  p1: Float64Array,
  p2: Float64Array,
  p3: Float64Array,
  powerIndex: number,
  v0: number,
  v1: number,
  v2: number,
  v3: number,
): void => {
  const w0 = p0[powerIndex]!;
  const w1 = p1[powerIndex]!;
  const w2 = p2[powerIndex]!;
  const w3 = p3[powerIndex]!;

  const w0Hi = Math.floor(w0 * INV22);
  const b0 = w0 - w0Hi * TWO22;
  const w1Hi = Math.floor(w1 * INV11);
  const w1Lo = w1 - w1Hi * TWO11;
  const b1 = w0Hi + w1Lo * TWO11;
  const b2 = w1Hi;
  const b3 = w2 & MASK22;
  const b4 = (w2 >>> 22) + ((w3 & 0xfff) << 10);
  const b5 = w3 >>> 12;

  mulAddFourLimbBlock(state, b0, b1, b2, b3, b4, b5, v0, v1, v2, v3);
};

export const mulLimbsByPowerEntry = (
  state: FieldLimbs,
  p0: Float64Array,
  p1: Float64Array,
  p2: Float64Array,
  p3: Float64Array,
  powerIndex: number,
  u0: number,
  u1: number,
  u2: number,
  u3: number,
  u4: number,
  u5: number,
): void => {
  const w0 = p0[powerIndex]!;
  const w1 = p1[powerIndex]!;
  const w2 = p2[powerIndex]!;
  const w3 = p3[powerIndex]!;

  const w0Hi = Math.floor(w0 * INV22);
  const b0 = w0 - w0Hi * TWO22;
  const w1Hi = Math.floor(w1 * INV11);
  const w1Lo = w1 - w1Hi * TWO11;
  const b1 = w0Hi + w1Lo * TWO11;
  const b2 = w1Hi;
  const b3 = w2 & MASK22;
  const b4 = (w2 >>> 22) + ((w3 & 0xfff) << 10);
  const b5 = w3 >>> 12;

  mulAddLimbs(state, b0, b1, b2, b3, b4, b5, u0, u1, u2, u3, u4, u5);
};

export const mulTableEntries = (
  a: Float64Array,
  aOffset: number,
  b: Float64Array,
  bOffset: number,
  out: Float64Array,
  outOffset: number,
): void => {
  const tmp: FieldLimbs = {
    h0: a[aOffset]!,
    h1: a[aOffset + 1]!,
    h2: a[aOffset + 2]!,
    h3: a[aOffset + 3]!,
    h4: a[aOffset + 4]!,
    h5: a[aOffset + 5]!,
  };
  mulAddFromTable(tmp, b, bOffset, 0, 0, 0, 0, 0, 0);
  out[outOffset] = tmp.h0;
  out[outOffset + 1] = tmp.h1;
  out[outOffset + 2] = tmp.h2;
  out[outOffset + 3] = tmp.h3;
  out[outOffset + 4] = tmp.h4;
  out[outOffset + 5] = tmp.h5;
};

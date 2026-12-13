// TypeScript 5.9 does not yet ship lib definitions for the TC39 Stage 4
// Uint8Array Base64/Hex methods available natively in Node 26, workerd, and
// current browsers.
// https://tc39.es/proposal-arraybuffer-base64/spec/
interface Uint8ArrayFromBase64Options {
  alphabet?: 'base64' | 'base64url';
  lastChunkHandling?: 'loose' | 'strict' | 'stop-before-partial';
}

interface Uint8ArrayToBase64Options {
  alphabet?: 'base64' | 'base64url';
  omitPadding?: boolean;
}

interface Uint8ArrayBase64Constructor extends Uint8ArrayConstructor {
  fromBase64(string: string, options?: Uint8ArrayFromBase64Options): Uint8Array<ArrayBuffer>;
  fromHex(string: string): Uint8Array<ArrayBuffer>;
}

interface Uint8ArrayWithBase64 extends Uint8Array {
  toBase64(options?: Uint8ArrayToBase64Options): string;
  toHex(): string;
}

const uint8Array = Uint8Array as Uint8ArrayBase64Constructor;

const ASCII_WHITESPACE = /[\t\n\f\r ]/g;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_BODY = /^[A-Za-z0-9+/]*$/;

export const normalizeForgivingBase64 = (value: string): string => {
  // https://infra.spec.whatwg.org/#forgiving-base64-decode
  let normalized = value.replace(ASCII_WHITESPACE, '');
  if (normalized.length % 4 === 0) {
    normalized = normalized.endsWith('==')
      ? normalized.slice(0, -2)
      : normalized.endsWith('=') ? normalized.slice(0, -1) : normalized;
  }
  const remainder = normalized.length % 4;
  if (remainder === 1) throw new Error('Invalid base64 length');
  if (!BASE64_BODY.test(normalized)) throw new Error('Invalid base64 character');
  if (remainder === 2 || remainder === 3) {
    const index = BASE64_ALPHABET.indexOf(normalized.at(-1)!);
    const canonical = BASE64_ALPHABET[index & (remainder === 2 ? 0x30 : 0x3c)]!;
    normalized = `${normalized.slice(0, -1)}${canonical}`;
  }
  return normalized.padEnd(normalized.length + (4 - remainder) % 4, '=');
};

export const decodeForgivingBase64 = (value: string): Uint8Array<ArrayBuffer> =>
  uint8Array.fromBase64(value, { alphabet: 'base64', lastChunkHandling: 'loose' });

export const decodeForgivingBase64url = (value: string): Uint8Array<ArrayBuffer> =>
  uint8Array.fromBase64(value, { alphabet: 'base64url', lastChunkHandling: 'loose' });

export const encodeBase64 = (bytes: Uint8Array): string => (bytes as Uint8ArrayWithBase64).toBase64();

export const encodeBase64url = (bytes: Uint8Array): string =>
  (bytes as Uint8ArrayWithBase64).toBase64({ alphabet: 'base64url', omitPadding: true });

export const encodeHex = (bytes: Uint8Array): string => (bytes as Uint8ArrayWithBase64).toHex();

export const decodeHex = (value: string): Uint8Array<ArrayBuffer> => uint8Array.fromHex(value);

// Strict TC39 `fromBase64` rejects invalid symbols, unpadded tails, and
// non-zero trailing bits, but still skips ASCII whitespace (`\t\n\f\r `).
// Because strict mode requires the non-whitespace stream length to be a
// multiple of 4, any skipped whitespace removes at least 4 characters
// (reducing decoded output by >= 3 bytes), whereas trailing `=` accounts for
// at most 2 bytes. Comparing `bytes.length` against `(length >>> 2) * 3 - padding`
// rejects all whitespace in O(1) without a regex scan or round-trip re-encode.
export const decodeCanonicalBase64 = (value: string): Uint8Array<ArrayBuffer> | null => {
  const { length } = value;
  if ((length & 3) !== 0) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = uint8Array.fromBase64(value, { alphabet: 'base64', lastChunkHandling: 'strict' });
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return bytes.length === (length >>> 2) * 3 - padding ? bytes : null;
};

// Appending `m = (4 - (length & 3)) & 3` trailing `=` pads an unpadded input
// to a multiple of 4 (`L + m = 4Q`) so `lastChunkHandling: 'strict'` validates
// zero trailing bits. If strict decoding succeeds with `w = 4t` skipped ASCII
// whitespace characters and `e` existing `=` characters in `value`, then
// `bytes.length === (3Q - m) - 3t - e`; equality with `3Q - m` holds iff
// `t === 0` and `e === 0`.
export const decodeCanonicalBase64url = (value: string): Uint8Array<ArrayBuffer> | null => {
  const { length } = value;
  const remainder = length & 3;
  if (remainder === 1 || value.endsWith('=')) return null;
  const padded = remainder === 0 ? value : remainder === 2 ? `${value}==` : `${value}=`;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = uint8Array.fromBase64(padded, { alphabet: 'base64url', lastChunkHandling: 'strict' });
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const expectedLength = (length >>> 2) * 3 + (remainder === 0 ? 0 : remainder - 1);
  return bytes.length === expectedLength ? bytes : null;
};

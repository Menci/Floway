import { base64, hex } from '@scure/base';

/**
 * Parse a hex string into bytes. Throws on odd length or any non-hex
 * character — `parseInt('zz', 16)` returns NaN which would otherwise
 * silently write the byte slot as 0 and let a typo through wire framing.
 */
export const hexDecode = (s: string): Uint8Array<ArrayBuffer> => {
  return new Uint8Array(hex.decode(s));
};

export const base64EncodeBytes = (bytes: Uint8Array): string => base64.encode(bytes);

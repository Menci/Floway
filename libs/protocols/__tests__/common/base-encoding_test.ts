import { describe, expect, test } from 'vitest';

import {
  decodeCanonicalBase64,
  decodeCanonicalBase64url,
  decodeForgivingBase64,
  decodeForgivingBase64url,
  decodeHex,
  encodeBase64,
  encodeBase64url,
  encodeHex,
} from '../../src/common/base-encoding.ts';

describe('base encoding', () => {
  test('implements the Web decoder policy for whitespace and omitted padding', () => {
    expect(decodeForgivingBase64(' Zm9v\nYg\t')).toEqual(new TextEncoder().encode('foob'));
    expect(decodeForgivingBase64url(' -_8=\r\n')).toEqual(new Uint8Array([0xfb, 0xff]));
  });

  test('accepts non-zero trailing padding bits and rejects partial padding and wrong alphabets', () => {
    expect(new TextDecoder().decode(decodeForgivingBase64('Zh=='))).toBe('f');
    expect(decodeForgivingBase64url('-x')).toEqual(new Uint8Array([0xfb]));
    expect(() => decodeForgivingBase64('Zg=')).toThrow();
    expect(() => decodeForgivingBase64url('+/8=')).toThrow();
  });

  test('encodes Base64, unpadded Base64URL, and lowercase hex including subarrays', () => {
    const backed = new Uint8Array([0x99, 0xfb, 0xff, 0x01, 0x99]);
    const slice = backed.subarray(1, 3);
    expect(encodeBase64(slice)).toBe('+/8=');
    expect(encodeBase64url(slice)).toBe('-_8');
    expect(encodeHex(slice)).toBe('fbff');
    expect(decodeHex('FBff')).toEqual(new Uint8Array([0xfb, 0xff]));
    expect(() => decodeHex('00 ')).toThrow();
  });

  test('decodeCanonicalBase64 accepts canonical padded standard Base64 and rejects non-canonical forms', () => {
    expect(decodeCanonicalBase64('')).toEqual(new Uint8Array());
    expect(decodeCanonicalBase64('YQ==')).toEqual(new Uint8Array([0x61]));
    expect(decodeCanonicalBase64('+/8=')).toEqual(new Uint8Array([0xfb, 0xff]));
    expect(decodeCanonicalBase64('YWJj')).toEqual(new Uint8Array([0x61, 0x62, 0x63]));

    for (const input of ['YQ', '====', 'YR==', '-_8=', '    YWJj', '    YQ==']) {
      expect(decodeCanonicalBase64(input), JSON.stringify(input)).toBeNull();
    }
  });

  test('decodeCanonicalBase64url accepts canonical unpadded Base64URL and rejects non-canonical forms', () => {
    expect(decodeCanonicalBase64url('')).toEqual(new Uint8Array());
    expect(decodeCanonicalBase64url('YQ')).toEqual(new Uint8Array([0x61]));
    expect(decodeCanonicalBase64url('-_8')).toEqual(new Uint8Array([0xfb, 0xff]));
    expect(decodeCanonicalBase64url('YWJj')).toEqual(new Uint8Array([0x61, 0x62, 0x63]));

    for (const input of ['Y', 'YQ==', 'Y=Q', 'YR', '+/8', 'YWJj    ', 'YQ    ', 'YQ=    ']) {
      expect(decodeCanonicalBase64url(input), JSON.stringify(input)).toBeNull();
    }
  });
});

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
    expect(encodeBase64(new Uint8Array())).toBe('');
    expect(encodeBase64(slice)).toBe('+/8=');
    expect(encodeBase64url(new Uint8Array())).toBe('');
    expect(encodeBase64url(slice)).toBe('-_8');
    expect(encodeBase64url(new Uint8Array([0x61]))).toBe('YQ');
    expect(encodeHex(slice)).toBe('fbff');
    expect(decodeHex('FBff')).toEqual(new Uint8Array([0xfb, 0xff]));
    expect(() => decodeHex('0')).toThrow();
    expect(() => decodeHex('zz')).toThrow();
    expect(() => decodeHex('00 ')).toThrow();
  });

  test('decodeCanonicalBase64 accepts canonical padded standard Base64 and rejects every non-canonical form', () => {
    expect(decodeCanonicalBase64('')).toEqual(new Uint8Array());
    expect(decodeCanonicalBase64('YQ==')).toEqual(new Uint8Array([0x61]));
    expect(decodeCanonicalBase64('YWI=')).toEqual(new Uint8Array([0x61, 0x62]));
    expect(decodeCanonicalBase64('YWJj')).toEqual(new Uint8Array([0x61, 0x62, 0x63]));
    expect(decodeCanonicalBase64('+/8=')).toEqual(new Uint8Array([0xfb, 0xff]));

    const rejected = [
      // Missing, partial, excess, or misplaced padding
      'Y', 'YQ', 'YQ=', 'YWI', 'A===', '====', 'YQ====', 'Y=Q=', '==YQ',
      // Non-zero trailing padding bits
      'YR==', 'YWJ=',
      // Wrong alphabet (Base64URL characters)
      'YW-j', 'YW_j', '-_8=',
      // ASCII and non-ASCII whitespace (including 4-char whitespace groups matching mod 4)
      '    ', 'YQ ', 'YWJj\n', 'YQ==    ', '    YQ==', 'Y Q==', 'Y   Q==',
      'YQ  ==', 'YQ= =', 'Y Q = = ', 'YQ==\r\n\t ', 'YWJj\v', 'YWJj\u00a0',
      'YW  Jj  ', '    YWJj', 'YWJj    ',
    ];
    for (const input of rejected) {
      expect(decodeCanonicalBase64(input), JSON.stringify(input)).toBeNull();
    }
  });

  test('decodeCanonicalBase64url accepts canonical unpadded Base64URL and rejects every non-canonical form', () => {
    expect(decodeCanonicalBase64url('')).toEqual(new Uint8Array());
    expect(decodeCanonicalBase64url('YQ')).toEqual(new Uint8Array([0x61]));
    expect(decodeCanonicalBase64url('YWI')).toEqual(new Uint8Array([0x61, 0x62]));
    expect(decodeCanonicalBase64url('YWJj')).toEqual(new Uint8Array([0x61, 0x62, 0x63]));
    expect(decodeCanonicalBase64url('-_8')).toEqual(new Uint8Array([0xfb, 0xff]));

    const rejected = [
      // Invalid length or any padding characters
      'Y', 'YQ==', 'YQ=', 'YWI=', 'A===', '====', 'Y=Q', 'Y=Q=', 'YQ====', 'YQ=    ',
      // Non-zero trailing padding bits
      'YR', 'YWJ',
      // Wrong alphabet (standard Base64 characters)
      'YW+j', 'YW/j', '+/8',
      // ASCII and non-ASCII whitespace (including 4-char whitespace groups)
      '    ', 'YQ ', 'YWJj\n', 'YQ    ', '  YQ  ', '    YQ', 'YWI    ',
      'YQ==    ', '    YQ==', 'YWJj    ', '    YWJj', 'Y W J j ', 'YWJj\r\n\t ',
      'YWJj\v', 'YWJj\u00a0',
    ];
    for (const input of rejected) {
      expect(decodeCanonicalBase64url(input), JSON.stringify(input)).toBeNull();
    }
  });

  test('canonical decoders match strict round-trip equivalence across lengths and perturbations', () => {
    const whitespace = [' ', '\t', '\n', '\r', '\f'];
    for (let byteLength = 0; byteLength <= 64; byteLength += 1) {
      const bytes = Uint8Array.from({ length: byteLength }, (_, index) => (index * 73 + byteLength * 19) & 0xff);
      const b64 = encodeBase64(bytes);
      const b64url = encodeBase64url(bytes);

      expect(decodeCanonicalBase64(b64)).toEqual(bytes);
      expect(decodeCanonicalBase64url(b64url)).toEqual(bytes);

      // Inject 1..4 whitespace chars at start, middle, and end; every variant must be rejected.
      for (const padLen of [1, 2, 3, 4]) {
        const ws = whitespace[byteLength % whitespace.length]!.repeat(padLen);
        const mid = b64.length >>> 1;
        for (const mutated of [`${ws}${b64}`, `${b64}${ws}`, `${b64.slice(0, mid)}${ws}${b64.slice(mid)}`]) {
          expect(decodeCanonicalBase64(mutated)).toBeNull();
        }
        const urlMid = b64url.length >>> 1;
        for (const mutated of [`${ws}${b64url}`, `${b64url}${ws}`, `${b64url.slice(0, urlMid)}${ws}${b64url.slice(urlMid)}`]) {
          expect(decodeCanonicalBase64url(mutated)).toBeNull();
        }
      }

      // Padded base64 is never canonical unpadded base64url when padding is present,
      // and unpadded base64url is never canonical padded base64 when length is not a multiple of 4.
      if (b64.endsWith('=')) expect(decodeCanonicalBase64url(b64)).toBeNull();
      if ((b64url.length & 3) !== 0) expect(decodeCanonicalBase64(b64url)).toBeNull();
    }
  });
});

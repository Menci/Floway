import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { expect, test } from 'vitest';

import {
  deriveServerSecretSubkey,
  parseServerSecret,
  type ServerSecretDomain,
} from '../src/server-secret.ts';
import { decodeHex } from '@floway-dev/protocols/common';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';

test('parseServerSecret accepts only the canonical serialized form', () => {
  const secret = 'ab'.repeat(32);
  assertEquals(parseServerSecret(secret), secret);
  for (const invalid of [undefined, 'ab'.repeat(31), 'AB'.repeat(32), `${'ab'.repeat(31)}zz`]) {
    assertThrows(
      () => parseServerSecret(invalid),
      Error,
    );
  }
});

test('deriveServerSecretSubkey derives domain-separated 256-bit HKDF-SHA256 subkeys and rejects invalid secrets', () => {
  const secret = '11'.repeat(32);
  const domains: readonly ServerSecretDomain[] = ['affinity', 'responses-content', 'sidecar'];
  const encoder = new TextEncoder();

  for (const domain of domains) {
    const subkey = deriveServerSecretSubkey(secret, domain);
    expect(subkey.buffer).toBeInstanceOf(ArrayBuffer);

    const expected = hkdf(
      sha256,
      decodeHex(secret),
      encoder.encode('floway:server-secret:v1'),
      encoder.encode(`floway:server-secret:subkey:v1:${domain}`),
      32,
    );
    expect(subkey).toEqual(expected);
  }

  expect(() => deriveServerSecretSubkey('not-hex', 'affinity')).toThrow(TypeError);
});

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';

import { appendOpaqueTrailer, decodeOpaqueValue, encodeOpaqueValue, splitOpaqueTrailer } from '../src/opaque-trailer.ts';

test('opaque values preserve canonical Base64 alphabets byte-for-byte', () => {
  expect(decodeOpaqueValue('AP+A')).toEqual({ bytes: new Uint8Array([0x00, 0xff, 0x80]), origin: 'base64' });
  expect(decodeOpaqueValue('AP-A')).toEqual({ bytes: new Uint8Array([0x00, 0xff, 0x80]), origin: 'base64url' });
  expect(encodeOpaqueValue(new Uint8Array([0x00, 0xff, 0x80]), 'base64')).toBe('AP+A');
  expect(encodeOpaqueValue(new Uint8Array([0x00, 0xff, 0x80]), 'base64url')).toBe('AP-A');
});

test.each([8191, 8192, 8193])(
  'raw opaque values preserve BOMs and surrogate code units after %i characters',
  prefixLength => {
    const markers = String.fromCharCode(0xfeff, 0xd83d, 0xde00, 0xd800, 0x0000, 0xdfff, 0xfeff);
    const expected = markers[0] + 'a'.repeat(prefixLength) + markers.slice(1);
    const bytes = Buffer.from(expected, 'utf16le').swap16();
    const backing = Buffer.concat([Buffer.from([0xff]), bytes, Buffer.from([0xff])]);
    expect(encodeOpaqueValue(backing.subarray(1, -1), 'raw')).toBe(expected);
  },
);

test('retained raw opaque values use heap proportional to decoded text', () => {
  const output = execFileSync(process.execPath, [
    '--expose-gc',
    '--max-old-space-size=256',
    '--import', 'jiti/register',
    fileURLToPath(new URL('./fixtures/opaque-trailer-retained-heap.ts', import.meta.url)),
  ], {
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '', JITI_FS_CACHE: 'false' },
    timeout: 60_000,
  });
  const result = JSON.parse(output) as { count: number; codeUnits: number; retainedHeapBytes: number };
  expect(result.count).toBe(64);
  expect(result.codeUnits).toBe(64 * 6144);
  expect(Number.isFinite(result.retainedHeapBytes)).toBe(true);
  expect(result.retainedHeapBytes).toBeLessThan(result.codeUnits * 8 + 1024 * 1024);
}, 60_000);

test('opaque trailers freeze original-trailer-length framing and alphabet selection', () => {
  const base64 = appendOpaqueTrailer(
    { bytes: new Uint8Array([0x01, 0x02]), origin: 'base64' },
    new Uint8Array([0xaa, 0xbb, 0xcc]),
  );
  expect(base64).toBe('AQKqu8wAAw==');
  expect(splitOpaqueTrailer(base64)).toEqual({
    original: new Uint8Array([0x01, 0x02]),
    trailer: new Uint8Array([0xaa, 0xbb, 0xcc]),
  });

  const base64url = appendOpaqueTrailer(
    { bytes: new Uint8Array([0xfb, 0xff]), origin: 'base64url' },
    new Uint8Array([0x01, 0x02, 0x03]),
  );
  expect(base64url).toBe('-_8BAgMAAw');
  expect(splitOpaqueTrailer(base64url)).toEqual({
    original: new Uint8Array([0xfb, 0xff]),
    trailer: new Uint8Array([0x01, 0x02, 0x03]),
  });
});

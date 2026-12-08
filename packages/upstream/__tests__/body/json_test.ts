import { expect, test } from 'vitest';

import { encodeJsonBody, jsonByteChunks, sha256Json, sha256JsonHex } from '../../src/body/json.ts';
import { jsonInteger } from '@floway-dev/protocols/common';

const textDecoder = new TextDecoder();

test('encodeJsonBody preserves exact raw integer tokens without precision loss', () => {
  const value = { properties: { items: { maxItems: jsonInteger(9007199254740993n) } } };
  const expected = '{"properties":{"items":{"maxItems":9007199254740993}}}';
  const bytes = encodeJsonBody(value);

  expect(textDecoder.decode(bytes)).toBe(expected);
  expect(bytes.byteLength).toBe(new TextEncoder().encode(expected).byteLength);
});

test('encodeJsonBody preserves custom Proxy ownKeys order by identity', () => {
  const target: Record<string, number> = { a: 1, b: 2, c: 3 };
  const proxy = new Proxy(target, {
    ownKeys: () => ['c', 'a', 'b'],
  });

  const bytes = encodeJsonBody({ wrapped: proxy });
  expect(textDecoder.decode(bytes)).toBe('{"wrapped":{"c":3,"a":1,"b":2}}');
});

test.each([
  { plain: 'text', escaped: '\b\f\n\r\t"\\', unicode: '中文😀', lone: '\ud800' },
  { exponent: 1e21, negativeExponent: -1e21, largeInteger: 1e20 },
])('encodeJsonBody matches JSON.stringify bytes for JSON request values', value => {
  const expected = JSON.stringify(value);
  const bytes = encodeJsonBody(value);

  expect(bytes).toEqual(new TextEncoder().encode(expected));
});

test('encodeJsonBody and jsonByteChunks handle large multi-image payloads cleanly', () => {
  const image = 'A'.repeat(1024 * 1024);
  const value = { input: Array.from({ length: 4 }, (_, index) => ({ index, image })) };

  const chunks = [...jsonByteChunks(value)];
  const body = encodeJsonBody(value);
  const expected = JSON.stringify(value);

  expect(textDecoder.decode(body)).toBe(expected);
  expect(chunks.length).toBeGreaterThan(2);
  expect(Math.max(...chunks.map(chunk => chunk.byteLength))).toBeLessThan(body.byteLength / 2);
});

test('encodeJsonBody rejects circular request values', () => {
  const value: { self?: unknown } = {};
  value.self = value;

  expect(() => encodeJsonBody(value)).toThrow(TypeError);
});

test('sha256Json hashes the exact prefixed JSON byte sequence incrementally', async () => {
  const value = {
    images: Array.from({ length: 4 }, (_, index) => ({ index, data: 'A'.repeat(1024 * 1024) })),
    exponent: 1e21,
    unicode: '中文😀\ud800',
  };
  const prefix = 'instructions\u0001';
  const expected = new Uint8Array(await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${prefix}${JSON.stringify(value)}`),
  ));

  expect(sha256Json(value, prefix)).toEqual(expected);
  expect(sha256JsonHex(value, prefix)).toBe([...expected].map(byte => byte.toString(16).padStart(2, '0')).join(''));
});

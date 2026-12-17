import { expect, test } from 'vitest';

import {
  encodeJsonBody,
  jsonByteChunks,
  jsonEscapedStringUtf8ByteLength,
} from '../../src/common/json-encode.ts';
import { jsonInteger } from '../../src/common/json.ts';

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

test('jsonByteChunks bounds chunk sizes even for a single multi-MB plain or escaped string with surrogate boundaries', () => {
  const plain = 'A'.repeat(1024 * 1024);
  const escaped = `${'x'.repeat(32 * 1024 - 1)}😀\n"\\中文\ud800\udc00\ud800\u0000${'y'.repeat(128 * 1024)}`;
  const value = { plain, escaped };

  const chunks = [...jsonByteChunks(value)];
  const body = encodeJsonBody(value);
  const expected = JSON.stringify(value);

  expect(textDecoder.decode(body)).toBe(expected);
  expect(Math.max(...chunks.map(chunk => chunk.byteLength))).toBeLessThanOrEqual(256 * 1024);
  expect(chunks.length).toBeGreaterThan(30);
});

test('jsonEscapedStringUtf8ByteLength matches JSON.stringify UTF-8 byte length across edge cases', () => {
  const samples = [
    '',
    'plain ascii 123',
    '\u0000\u0008\u0009\u000a\u000c\u000d\u001f"\\',
    '\uFEFF中文😀👨‍👩‍👧‍👦',
    '\ud800',
    '\udc00',
    'a\ud800b\udc00c\ud83d\ude00d\ud83d',
    `${'q'.repeat(32 * 1024 - 1)}😀\n"\\`,
  ];
  const encoder = new TextEncoder();
  for (const sample of samples) {
    const expected = encoder.encode(JSON.stringify(sample).slice(1, -1)).byteLength;
    expect(jsonEscapedStringUtf8ByteLength(sample)).toBe(expected);
  }
});

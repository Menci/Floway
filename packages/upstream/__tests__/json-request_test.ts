import { expect, test } from 'vitest';

import { encodeJsonBody, jsonByteChunks } from '../src/json-request.ts';
import { jsonInteger } from '@floway-dev/protocols/common';

test('encodeJsonBody preserves exact raw integer tokens verbatim', () => {
  const value = { properties: { items: { maxItems: jsonInteger(9007199254740993n) } } };
  const expected = '{"properties":{"items":{"maxItems":9007199254740993}}}';
  const bytes = encodeJsonBody(value);
  expect(new TextDecoder().decode(bytes)).toBe(expected);
});

test.each([
  { plain: 'text', escaped: '\b\f\n\r\t"\\', unicode: '中文😀', lone: '\ud800' },
  { exponent: 1e21, negativeExponent: -1e21, largeInteger: 1e20 },
])('encodeJsonBody matches JSON.stringify UTF-8 bytes', value => {
  const expected = new TextEncoder().encode(JSON.stringify(value));
  expect(encodeJsonBody(value)).toEqual(expected);
});

test('jsonByteChunks streams a multi-image document without coalescing the complete payload', () => {
  const image = 'A'.repeat(1024 * 1024);
  const value = { input: Array.from({ length: 4 }, (_, index) => ({ index, image })) };
  const chunks = [...jsonByteChunks(value)];
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const decoder = new TextDecoder();
  const output = chunks.map(chunk => decoder.decode(chunk, { stream: true })).join('') + decoder.decode();

  expect(output).toBe(JSON.stringify(value));
  expect(Math.max(...chunks.map(chunk => chunk.byteLength))).toBeLessThan(totalBytes / 2);
});

test('encodeJsonBody rejects circular and undefined values', () => {
  const circular: { self?: unknown } = {};
  circular.self = circular;

  expect(() => encodeJsonBody(circular)).toThrow();
  expect(() => encodeJsonBody(undefined)).toThrow(TypeError);
});

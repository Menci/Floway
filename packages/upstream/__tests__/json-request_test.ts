import { expect, test } from 'vitest';

import { encodeJsonBody, jsonByteChunks } from '../src/json-request.ts';
import { jsonInteger, parseJSONWithRawNumbers } from '@floway-dev/protocols/common';

test('encodeJsonBody preserves exact JSON.rawJSON number tokens', () => {
  const value = {
    properties: {
      items: { maxItems: jsonInteger(9007199254740993n) },
      ratio: (parseJSONWithRawNumbers('{"v":1.0}') as { v: unknown }).v,
    },
  };
  const encoded = encodeJsonBody(value);
  expect(new TextDecoder().decode(encoded)).toBe('{"properties":{"items":{"maxItems":9007199254740993},"ratio":1.0}}');
});

test.each([
  { plain: 'text', escaped: '\b\f\n\r\t"\\', unicode: '中文😀', lone: '\ud800' },
  { exponent: 1e21, negativeExponent: -1e21, largeInteger: 1e20 },
])('encodeJsonBody and jsonByteChunks match JSON.stringify UTF-8 bytes', value => {
  const expected = JSON.stringify(value);
  const expectedBytes = new TextEncoder().encode(expected);
  expect(encodeJsonBody(value)).toEqual(expectedBytes);

  const chunks = [...jsonByteChunks(value)];
  const decoder = new TextDecoder();
  const output = chunks.map(chunk => decoder.decode(chunk, { stream: true })).join('') + decoder.decode();
  expect(output).toBe(expected);
});

test('encodeJsonBody rejects circular and non-JSON-serializable values', () => {
  const circular: { self?: unknown } = {};
  circular.self = circular;
  expect(() => encodeJsonBody(circular)).toThrow(TypeError);
  expect(() => encodeJsonBody(undefined)).toThrow(TypeError);
});

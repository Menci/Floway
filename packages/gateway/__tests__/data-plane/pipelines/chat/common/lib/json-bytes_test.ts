import { describe, expect, test } from 'vitest';

import { estimateJsonValueBytes } from '../../../../../../src/data-plane/pipelines/chat/common/lib/json-bytes.ts';
import { parseJSONWithRawNumbers } from '@floway-dev/protocols/common';

const buildDeepArray = (depth: number, leaf: unknown): unknown => {
  let current: unknown = leaf;
  for (let i = 0; i < depth; i++) {
    current = [current];
  }
  return current;
};

const buildDeepObject = (depth: number, leaf: unknown): unknown => {
  let current: unknown = leaf;
  for (let i = 0; i < depth; i++) {
    current = { a: current };
  }
  return current;
};

describe('estimateJsonValueBytes', () => {
  test('handles 5,000-level deep arrays and objects iteratively without RangeError', () => {
    const deepArray = buildDeepArray(5_000, 'ok');
    const arrayFull = estimateJsonValueBytes(deepArray, 1_000_000);
    expect(arrayFull).toBe(5_000 * 3 + 4);

    const arrayOverflow = estimateJsonValueBytes(deepArray, 500);
    expect(arrayOverflow).toBeGreaterThan(500);
    expect(arrayOverflow).toBeLessThan(1_000);

    const deepObject = buildDeepObject(5_000, 'ok');
    const objectFull = estimateJsonValueBytes(deepObject, 1_000_000);
    expect(objectFull).toBe(5_000 * 7 + 4);

    const objectOverflow = estimateJsonValueBytes(deepObject, 500);
    expect(objectOverflow).toBeGreaterThan(500);
    expect(objectOverflow).toBeLessThan(1_000);
  });

  test('immediately exceeds budget for NaN, zero, and negative budgets without walking deep trees', () => {
    const deep = buildDeepObject(5_000, 'payload');
    expect(estimateJsonValueBytes(deep, Number.NaN)).toBe(1);
    expect(estimateJsonValueBytes(deep, 0)).toBe(1);
    expect(estimateJsonValueBytes(deep, -1)).toBe(1);
  });

  test('accounts for rawJSON numbers and null-prototype objects', () => {
    const parsed = parseJSONWithRawNumbers('{"p":1.234567890123456789}') as Record<string, unknown>;
    expect(estimateJsonValueBytes(parsed, 1_000)).toBe(2 + (1 + 4) + '1.234567890123456789'.length);

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.k = 'v';
    expect(estimateJsonValueBytes(nullProto, 1_000)).toBe(2 + (1 + 4) + 3);
  });
});

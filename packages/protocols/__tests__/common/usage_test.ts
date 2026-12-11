import { expect, test } from 'vitest';

import { billableServiceTier, splitCacheWriteTokens, splitInclusiveInputTokens, splitInclusiveOutputTokens, usageUpstreamDimensionValue, usageUpstreamFromDimensionValue } from '../../src/common/usage.ts';

test('Usage upstream dimension values round-trip null and opaque upstream IDs', () => {
  expect(usageUpstreamDimensionValue(null)).toBe('none');
  expect(usageUpstreamDimensionValue('none')).toBe('upstream:none');
  expect(usageUpstreamFromDimensionValue('none')).toBeNull();
  expect(usageUpstreamFromDimensionValue('upstream:none')).toBe('none');
  expect(() => usageUpstreamFromDimensionValue('unknown')).toThrowError();
});

test('service-tier normalization preserves authored open strings and maps base markers to null', () => {
  expect(billableServiceTier(undefined)).toBeNull();
  expect(billableServiceTier(' Default ')).toBeNull();
  expect(billableServiceTier('\tstandard\n')).toBeNull();
  expect(billableServiceTier('  ')).toBeNull();
  expect(billableServiceTier(' Priority ')).toBe(' Priority ');
});

test('inclusive input usage splits cache reads and writes into disjoint counts', () => {
  expect(splitInclusiveInputTokens(100, 30, 25)).toEqual({ input: 45, cacheRead: 30, cacheWrite: 25 });
});

test('inclusive output usage splits reasoning into a disjoint count', () => {
  expect(splitInclusiveOutputTokens(5, 2)).toEqual({ output: 3, reasoning: 2 });
  expect(() => splitInclusiveOutputTokens(5, 6)).toThrowError();
  expect(() => splitInclusiveOutputTokens(5, 1.5)).toThrowError();
});

test('cache-write usage splits the 1-hour subset from the wire total', () => {
  expect(splitCacheWriteTokens(9, 5)).toEqual({ cacheWrite: 4, cacheWrite1h: 5 });
  expect(splitCacheWriteTokens(undefined, 0)).toEqual({ cacheWrite: 0, cacheWrite1h: 0 });
  expect(() => splitCacheWriteTokens(4, 5)).toThrowError();
  expect(() => splitCacheWriteTokens(undefined, 1)).toThrowError();
});

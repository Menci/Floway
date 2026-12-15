import { expect, test } from 'vitest';

import { usageUpstreamDimensionValue, usageUpstreamFromDimensionValue } from '../src/usage-metrics.ts';

test('Usage upstream dimension values round-trip null and opaque upstream IDs', () => {
  expect(usageUpstreamDimensionValue(null)).toBe('none');
  expect(usageUpstreamDimensionValue('none')).toBe('upstream:none');
  expect(usageUpstreamFromDimensionValue('none')).toBeNull();
  expect(usageUpstreamFromDimensionValue('upstream:none')).toBe('none');
  expect(() => usageUpstreamFromDimensionValue('unknown')).toThrowError();
});

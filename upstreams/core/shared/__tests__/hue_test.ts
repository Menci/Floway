import { expect, test } from 'vitest';

import { normalizeUpstreamHue, UPSTREAM_HUE_DEGREES } from '../src/hue.ts';

test('normalizeUpstreamHue accepts integers in [0, 360) and rejects everything else', () => {
  expect(normalizeUpstreamHue(0)).toBe(0);
  expect(normalizeUpstreamHue(UPSTREAM_HUE_DEGREES - 1)).toBe(359);
  for (const invalid of [-1, 360, 12.5, Number.NaN, '210', null, undefined]) {
    expect(() => normalizeUpstreamHue(invalid)).toThrow();
  }
});

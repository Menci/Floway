import { expect, test } from 'vitest';

import { normalizeDisabledPublicModelIds, parseDisabledPublicModelIdsWire } from '../src/disabled-public-models.ts';

test('normalizeDisabledPublicModelIds trims, drops empties, and de-dupes preserving order', () => {
  expect(
    normalizeDisabledPublicModelIds([' gpt-4o ', 'claude', 'gpt-4o', '', '  ', 'claude']),
  ).toEqual(['gpt-4o', 'claude']);
});

test('parseDisabledPublicModelIdsWire rejects non-array and non-string shapes', () => {
  expect(() => parseDisabledPublicModelIdsWire({})).toThrow(Error);
  expect(() => parseDisabledPublicModelIdsWire(['ok', 7])).toThrow(Error);
  expect(parseDisabledPublicModelIdsWire(undefined)).toEqual([]);
});

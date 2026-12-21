import { expect, test } from 'vitest';

import { assertUpstreamKind, isValidUpstreamKind } from '../src/record.ts';

test('upstream kind validation accepts valid slugs and rejects malformed ones', () => {
  expect(isValidUpstreamKind('acme-ai-2')).toBe(true);
  expect(assertUpstreamKind('acme-ai-2')).toBe('acme-ai-2');
  expect(isValidUpstreamKind('Bad_Kind')).toBe(false);
  expect(() => assertUpstreamKind('Bad_Kind')).toThrow(TypeError);
});

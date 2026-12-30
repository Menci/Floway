import { expect, test } from 'vitest';

import {
  assertUpstreamKind,
  isNamespacedUpstreamKind,
  isValidUpstreamKind,
} from '../src/record.ts';

test('upstream kind validation accepts built-in slugs and namespaced plugin kinds while rejecting malformed ones', () => {
  expect(isValidUpstreamKind('acme-ai-2')).toBe(true);
  expect(isNamespacedUpstreamKind('acme-ai-2')).toBe(false);
  expect(assertUpstreamKind('acme-ai-2')).toBe('acme-ai-2');

  expect(isValidUpstreamKind('acme.my-plugin:my-upstream')).toBe(true);
  expect(isNamespacedUpstreamKind('acme.my-plugin:my-upstream')).toBe(true);

  expect(isValidUpstreamKind('Bad_Kind')).toBe(false);
  expect(() => assertUpstreamKind('Bad_Kind')).toThrow(TypeError);
});

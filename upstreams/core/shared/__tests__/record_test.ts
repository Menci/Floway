import { expect, test } from 'vitest';

import {
  assertUpstreamKind,
  isNamespacedUpstreamKind,
  isValidUpstreamKind,
  UPSTREAM_KIND_NAMESPACE_PATTERN,
  UPSTREAM_KIND_SLUG_PATTERN,
} from '../src/record.ts';

test('upstream kind validation accepts built-in slugs and namespaced plugin kinds while rejecting malformed ones', () => {
  expect(isValidUpstreamKind('acme-ai-2')).toBe(true);
  expect(isNamespacedUpstreamKind('acme-ai-2')).toBe(false);
  expect(assertUpstreamKind('acme-ai-2')).toBe('acme-ai-2');

  expect(isValidUpstreamKind('acme.my_plugin-1:my-upstream')).toBe(true);
  expect(isNamespacedUpstreamKind('acme.my_plugin-1:my-upstream')).toBe(true);
  expect(UPSTREAM_KIND_NAMESPACE_PATTERN.test('a'.repeat(64))).toBe(true);
  expect(UPSTREAM_KIND_NAMESPACE_PATTERN.test('a'.repeat(65))).toBe(false);
  expect(UPSTREAM_KIND_SLUG_PATTERN.test('my-upstream')).toBe(true);
  expect(UPSTREAM_KIND_SLUG_PATTERN.test('my.upstream')).toBe(false);

  expect(isValidUpstreamKind('Bad_Kind')).toBe(false);
  expect(isValidUpstreamKind('acme:one:two')).toBe(false);
  expect(isNamespacedUpstreamKind('acme:one:two')).toBe(false);
  expect(() => assertUpstreamKind('Bad_Kind')).toThrow(TypeError);
});

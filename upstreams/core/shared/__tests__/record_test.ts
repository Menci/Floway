import { expect, test } from 'vitest';

import {
  assertUpstreamKind,
  isBuiltinUpstreamKindFormat,
  isNamespacedUpstreamKind,
  isValidUpstreamKind,
} from '../src/record.ts';

test('upstream kind validation accepts built-in slugs and namespaced plugin kinds while rejecting malformed ones', () => {
  expect(isValidUpstreamKind('acme-ai-2')).toBe(true);
  expect(isBuiltinUpstreamKindFormat('acme-ai-2')).toBe(true);
  expect(isNamespacedUpstreamKind('acme-ai-2')).toBe(false);
  expect(assertUpstreamKind('acme-ai-2')).toBe('acme-ai-2');

  expect(isValidUpstreamKind('acme.my-plugin:my-upstream')).toBe(true);
  expect(isBuiltinUpstreamKindFormat('acme.my-plugin:my-upstream')).toBe(false);
  expect(isNamespacedUpstreamKind('acme.my-plugin:my-upstream')).toBe(true);
  expect(assertUpstreamKind('acme.my-plugin:my-upstream')).toBe('acme.my-plugin:my-upstream');

  for (const invalid of ['Bad_Kind', 'acme.plugin', ':slug', 'acme:', 'acme:a:b', 'acme:-slug', '-acme:slug', 'acme:Bad']) {
    expect(isValidUpstreamKind(invalid), invalid).toBe(false);
    expect(() => assertUpstreamKind(invalid), invalid).toThrow(TypeError);
  }
});

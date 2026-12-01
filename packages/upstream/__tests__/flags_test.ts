import { expect, test } from 'vitest';

import { OPTIONAL_FLAG_IDS, resolveEffectiveFlags } from '../src/flags.ts';

// Layer precedence is one rule applied consistently: later layers win, a `true`
// adds, a `false` removes (including a flag an earlier layer added), and an
// absent key inherits.
test.each([
  ['a later layer forces off an earlier true', [{ 'strip-prompt-cache-key': true }, { 'strip-prompt-cache-key': false }], []],
  ['undefined layers are skipped', [undefined, { 'strip-prompt-cache-key': true }, undefined], ['strip-prompt-cache-key']],
  [
    'preserves rewrite-all-system-to-user alongside other flags in canonical order',
    [{ 'strip-prompt-cache-key': true }, { 'rewrite-all-system-to-user': true }],
    ['rewrite-all-system-to-user', 'strip-prompt-cache-key'],
  ],
])('provider flags: resolveEffectiveFlags — %s', (_label, layers, expected) => {
  const result = resolveEffectiveFlags(layers as Parameters<typeof resolveEffectiveFlags>[0]);
  expect(Array.isArray(result)).toBe(true);
  expect(result).toEqual(expected);
});

test('OPTIONAL_FLAG_IDS includes rewrite-all-system-to-user and excludes vendor-kimi', () => {
  expect(OPTIONAL_FLAG_IDS).toContain('rewrite-all-system-to-user');
  expect(OPTIONAL_FLAG_IDS as readonly string[]).not.toContain('vendor-kimi');
});

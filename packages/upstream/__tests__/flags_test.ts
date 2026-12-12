import { expect, test } from 'vitest';

import { hasFlag, resolveEffectiveFlags, type FlagId, type FlagOverrides } from '../src/flags.ts';

// Layer precedence is one rule applied consistently: later layers win, a `true`
// adds, a `false` removes (including a flag an earlier layer added), and an
// absent key inherits. Returned flags are deduplicated and deterministically sorted.
test.each<[string, readonly (FlagOverrides | undefined)[], readonly FlagId[]]>([
  ['a later layer forces off an earlier true', [{ 'strip-prompt-cache-key': true }, { 'strip-prompt-cache-key': false }], []],
  ['undefined layers are skipped', [undefined, { 'strip-prompt-cache-key': true }, undefined], ['strip-prompt-cache-key']],
  ['multiple enabled flags are deduplicated and sorted lexicographically', [
    { 'vendor-qwen': true, 'strip-billing-attribution': true },
    { 'vendor-qwen': true, 'empty-tools-tool-choice-none': true },
  ], ['empty-tools-tool-choice-none', 'strip-billing-attribution', 'vendor-qwen']],
])('upstream flags: resolveEffectiveFlags — %s', (_label, layers, expected) => {
  expect(resolveEffectiveFlags(layers)).toEqual(expected);
});

test('hasFlag checks both flag lists and model-like objects', () => {
  const flags: readonly FlagId[] = ['strip-prompt-cache-key', 'vendor-deepseek'];
  expect(hasFlag(flags, 'vendor-deepseek')).toBe(true);
  expect(hasFlag(flags, 'vendor-qwen')).toBe(false);
  expect(hasFlag({ enabledFlags: flags }, 'strip-prompt-cache-key')).toBe(true);
  expect(hasFlag({ enabledFlags: flags }, 'vendor-mistral')).toBe(false);
});

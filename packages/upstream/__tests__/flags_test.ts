import { test } from 'vitest';

import { OPTIONAL_FLAG_IDS, resolveEffectiveFlags, withoutUnavailableFlags, type FlagDefaults } from '../src/flags.ts';
import { assertEquals } from '@floway-dev/test-utils';

const ALL_OFF = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

// Layer precedence is one rule applied consistently: later layers win, a `true`
// adds, a `false` removes (including a flag an earlier layer added), and an
// absent key inherits. Each row is one position in that order.
test.each([
  ['a later layer forces off an earlier true', [{ 'strip-prompt-cache-key': true }, { 'strip-prompt-cache-key': false }], []],
  ['undefined layers are skipped', [undefined, { 'strip-prompt-cache-key': true }, undefined], ['strip-prompt-cache-key']],
])('provider flags: resolveEffectiveFlags — %s', (_label, layers, expected) => {
  assertEquals([...resolveEffectiveFlags(ALL_OFF, layers as Parameters<typeof resolveEffectiveFlags>[1])].sort(), expected);
});

test('provider flags: an unavailable flag resolves off whatever a layer says', () => {
  const defaults: FlagDefaults = { ...ALL_OFF, 'vendor-qwen': 'unavailable', 'strip-prompt-cache-key': true };
  assertEquals([...resolveEffectiveFlags(defaults, [{ 'vendor-qwen': true }, { 'vendor-qwen': true }])], ['strip-prompt-cache-key']);
  assertEquals(withoutUnavailableFlags({ 'vendor-qwen': true, 'vendor-mistral': false }, defaults), { 'vendor-mistral': false });
});

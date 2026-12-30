import { expect, test } from 'vitest';

import {
  cachedTokenConventionFromTotals,
  foldsExclusiveCacheTokens,
  foldsExclusiveReasoningTokens,
  reasoningTokenConventionFromTotals,
} from '../../../src/shared/metering/usage.ts';
import { assertEquals } from '@floway-dev/test-utils';

const counts = (overrides: Partial<Parameters<typeof foldsExclusiveCacheTokens>[1]> = {}) => ({
  inputTokens: 479,
  outputTokens: 373,
  totalTokens: 14164 as number | undefined,
  cacheRead: 13312,
  cacheWrite: 0,
  ...overrides,
});

test('the inclusive sum reaching total_tokens witnesses the inclusive convention', () => {
  assertEquals(
    cachedTokenConventionFromTotals({ inputTokens: 1000, outputTokens: 50, totalTokens: 1050, cacheRead: 400, cacheWrite: 0 }),
    'inclusive',
  );
});

test('a declaration the totals contradict raises rather than over-charging', () => {
  expect(() => foldsExclusiveCacheTokens(
    true,
    { inputTokens: 1000, outputTokens: 50, totalTokens: 1050, cacheRead: 400, cacheWrite: 0 },
    'up/model',
  )).toThrowError(/over-charge/);
});

test('an unexplained underflow raises', () => {
  expect(() => foldsExclusiveCacheTokens(false, counts({ totalTokens: undefined }), 'up/model'))
    .toThrowError(/set usageCachedTokensAccounting to exclusive/);
});

test('reasoningTokenConventionFromTotals detects inclusive and exclusive totals', () => {
  assertEquals(
    reasoningTokenConventionFromTotals({ inputTokens: 100, outputTokens: 80, totalTokens: 180, reasoningTokens: 30 }),
    'inclusive',
  );
  assertEquals(
    reasoningTokenConventionFromTotals({ inputTokens: 100, outputTokens: 50, totalTokens: 180, reasoningTokens: 30 }),
    'exclusive',
  );
  assertEquals(
    reasoningTokenConventionFromTotals({ inputTokens: 100, outputTokens: 50, totalTokens: undefined, reasoningTokens: 30 }),
    null,
  );
});

test('foldsExclusiveReasoningTokens honors auto, inclusive, and exclusive modes and fails loudly on impossible inclusive states', () => {
  // auto folds when total_tokens witnesses exclusive reporting.
  assertEquals(
    foldsExclusiveReasoningTokens('auto', { inputTokens: 100, outputTokens: 50, totalTokens: 180, reasoningTokens: 30 }, 'up/m'),
    true,
  );
  // auto keeps inclusive responses unchanged.
  assertEquals(
    foldsExclusiveReasoningTokens('auto', { inputTokens: 100, outputTokens: 80, totalTokens: 180, reasoningTokens: 30 }, 'up/m'),
    false,
  );
  // inclusive overrides an exclusive-looking total_tokens.
  assertEquals(
    foldsExclusiveReasoningTokens('inclusive', { inputTokens: 100, outputTokens: 80, totalTokens: 210, reasoningTokens: 30 }, 'up/m'),
    false,
  );
  // exclusive folds even when total_tokens omits reasoning or is absent.
  assertEquals(
    foldsExclusiveReasoningTokens('exclusive', { inputTokens: 100, outputTokens: 50, totalTokens: 150, reasoningTokens: 30 }, 'up/m'),
    true,
  );
  // auto and inclusive both fail loudly when reasoning_tokens exceeds output_tokens without an exclusive witness.
  expect(() => foldsExclusiveReasoningTokens('auto', { inputTokens: 100, outputTokens: 20, totalTokens: 120, reasoningTokens: 50 }, 'up/m'))
    .toThrowError(/set usageReasoningTokensAccounting to exclusive/);
  expect(() => foldsExclusiveReasoningTokens('inclusive', { inputTokens: 100, outputTokens: 20, totalTokens: 170, reasoningTokens: 50 }, 'up/m'))
    .toThrowError(/usageReasoningTokensAccounting is set to inclusive/);
});

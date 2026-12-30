import { test } from 'vitest';

import { reasoningEffortForBudget } from '../../src/shared/reasoning-budget.ts';
import { rawJsonNumber } from '@floway-dev/json-shared';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';

test.each([
  [0, 'none'],
  [1, 'low'],
  [2048, 'low'],
  [2049, 'medium'],
  [8192, 'medium'],
  [8193, 'high'],
  [32768, 'high'],
  [32769, 'xhigh'],
] as const)('budget %i approximates effort %s on a target without a budget slot', (budget, effort) => {
  assertEquals(reasoningEffortForBudget(budget), effort);
});

test('supports custom budget-to-effort thresholds', () => {
  const thresholds = { lowMax: 1000, mediumMax: 4000, highMax: 10000 };
  assertEquals(reasoningEffortForBudget(0, thresholds), 'none');
  assertEquals(reasoningEffortForBudget(1000, thresholds), 'low');
  assertEquals(reasoningEffortForBudget(1001, thresholds), 'medium');
  assertEquals(reasoningEffortForBudget(4000, thresholds), 'medium');
  assertEquals(reasoningEffortForBudget(4001, thresholds), 'high');
  assertEquals(reasoningEffortForBudget(10000, thresholds), 'high');
  assertEquals(reasoningEffortForBudget(10001, thresholds), 'xhigh');
});

test('approximates RawJsonNumber zero and overflow budgets and rejects non-numeric budgets', () => {
  assertEquals(reasoningEffortForBudget(rawJsonNumber('0.0')), 'none');
  assertEquals(reasoningEffortForBudget(rawJsonNumber('1e309')), 'xhigh');
  assertThrows(() => reasoningEffortForBudget(Number.NaN), RangeError);
});

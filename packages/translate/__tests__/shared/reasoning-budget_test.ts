import { test } from 'vitest';

import { reasoningEffortForBudget } from '../../src/shared/reasoning-budget.ts';
import { parseJSONWithRawNumbers, type JsonNumber } from '@floway-dev/protocols/common';
import { assertEquals } from '@floway-dev/test-utils';

test.each([
  [0, 'none'],
  [1, 'low'],
  [2048, 'low'],
  [2049, 'medium'],
  [8192, 'medium'],
  [8193, 'high'],
] as const)('budget %i approximates effort %s on a target without a budget slot', (budget, effort) => {
  assertEquals(reasoningEffortForBudget(budget), effort);
});

test.each([
  ['0.0', 'none'],
  ['1.0', 'low'],
  ['2048.0', 'low'],
  ['8192.0', 'medium'],
  ['16384.0', 'high'],
  ['-1e400', 'none'],
  ['1e400', 'high'],
] as const)('rawJSON budget %s approximates effort %s without primitive coercion errors', (raw, effort) => {
  const budget = parseJSONWithRawNumbers(raw) as JsonNumber;
  assertEquals(reasoningEffortForBudget(budget), effort);
});

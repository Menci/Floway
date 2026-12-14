import { expect, test } from 'vitest';

import { splitInclusiveInputTokens, splitInclusiveOutputTokens } from '../../src/common/usage.ts';

test('inclusive input usage splits cache reads and writes into disjoint counts', () => {
  expect(splitInclusiveInputTokens(100, 30, 25)).toEqual({ input: 45, cacheRead: 30, cacheWrite: 25 });
});

test('inclusive output usage splits reasoning into a disjoint count', () => {
  expect(splitInclusiveOutputTokens(5, 2)).toEqual({ output: 3, reasoning: 2 });
  expect(() => splitInclusiveOutputTokens(5, 6)).toThrowError();
  expect(() => splitInclusiveOutputTokens(5, 1.5)).toThrowError();
});

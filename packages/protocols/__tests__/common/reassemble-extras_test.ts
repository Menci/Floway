import { expect, test } from 'vitest';

import { captureExtras } from '../../src/common/reassemble-extras.ts';

test('captureExtras merges indexed array objects without mutating frozen chunks', () => {
  const firstEntry = Object.freeze({ index: 0, text: 'hello ', meta: Object.freeze({ a: 1 }) });
  const secondEntry = Object.freeze({ index: 0, text: 'world', meta: Object.freeze({ b: 2 }) });
  const chunk1 = Object.freeze({ ext: Object.freeze([firstEntry]) });
  const chunk2 = Object.freeze({ ext: Object.freeze([secondEntry]) });

  const acc: Record<string, unknown> = {};
  captureExtras(chunk1, new Set(), acc);
  captureExtras(chunk2, new Set(), acc);

  expect(acc).toEqual({
    ext: [{ index: 0, text: 'hello world', meta: { a: 1, b: 2 } }],
  });
  expect(firstEntry.text).toBe('hello ');
  expect(firstEntry.meta).toEqual({ a: 1 });
});

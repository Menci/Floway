import { test } from 'vitest';

import { captureExtras } from '../../src/common/reassemble-extras.ts';
import { isRawNumber, rawJsonNumber } from '@floway-dev/json-shared';
import { assertEquals } from '@floway-dev/test-utils';

const EMPTY_KNOWN = new Set<string>();

test('captureExtras merges contiguous indexed object arrays without mutating source chunks', () => {
  const chunk1 = { vendor_calls: [{ index: 0, id: 'call_0', text: 'hel', meta: { a: 1, tag: 'old' } }] };
  const chunk2 = {
    vendor_calls: [
      { index: 0, text: 'lo', meta: { b: 2, tag: 'new' }, extra: null },
      { index: 1, id: 'call_1', text: 'wor' },
    ],
  };
  const chunk3 = { vendor_calls: [{ index: 1, text: 'ld', done: true }] };

  const extras: Record<string, unknown> = {};
  captureExtras(chunk1, EMPTY_KNOWN, extras);
  captureExtras(chunk2, EMPTY_KNOWN, extras);
  captureExtras(chunk3, EMPTY_KNOWN, extras);

  assertEquals(extras.vendor_calls, [
    { index: 0, id: 'call_0', text: 'hello', meta: { a: 1, b: 2, tag: 'new' } },
    { index: 1, id: 'call_1', text: 'world', done: true },
  ]);
  assertEquals(chunk1.vendor_calls[0].text, 'hel');
  assertEquals(chunk1.vendor_calls[0].meta, { a: 1, tag: 'old' });
});

test('captureExtras merges out-of-order and non-zero starting indices by item index', () => {
  const extras: Record<string, unknown> = {};
  captureExtras({ items: [{ index: 1, text: 'second' }] }, EMPTY_KNOWN, extras);
  captureExtras({ items: [{ index: 0, text: 'first' }] }, EMPTY_KNOWN, extras);
  captureExtras({ items: [{ index: 1, text: '!' }] }, EMPTY_KNOWN, extras);

  assertEquals(extras.items, [
    { index: 0, text: 'first' },
    { index: 1, text: 'second!' },
  ]);
});

test('captureExtras merges sparse and large indices densely without holes or subsequent wipes', () => {
  const extras: Record<string, unknown> = {};
  captureExtras({ items: [{ index: 0, text: 'a' }] }, EMPTY_KNOWN, extras);
  captureExtras({ items: [{ index: 100, text: 'b1' }, { index: 10_000_000, text: 'big1' }] }, EMPTY_KNOWN, extras);
  captureExtras({ items: [{ index: 100, text: 'b2' }, { index: 10_000_000, text: 'big2' }] }, EMPTY_KNOWN, extras);
  captureExtras({ items: [{ index: 100, text: 'b3' }] }, EMPTY_KNOWN, extras);

  assertEquals(extras.items, [
    { index: 0, text: 'a' },
    { index: 100, text: 'b1b2b3' },
    { index: 10_000_000, text: 'big1big2' },
  ]);
  assertEquals(
    JSON.stringify(extras.items),
    '[{"index":0,"text":"a"},{"index":100,"text":"b1b2b3"},{"index":10000000,"text":"big1big2"}]',
  );
});

test('captureExtras appends non-safe-integer and negative indices as dense elements', () => {
  const extras: Record<string, unknown> = {};
  captureExtras({ items: [{ index: 0, text: 'zero' }] }, EMPTY_KNOWN, extras);
  captureExtras({
    items: [
      { index: 1.5, text: 'float' },
      { index: Infinity, text: 'inf' },
      { index: -Infinity, text: 'ninf' },
      { index: Number.NaN, text: 'nan' },
      { index: -1, text: 'neg' },
      { index: Number.MAX_SAFE_INTEGER + 1, text: 'unsafe' },
    ],
  }, EMPTY_KNOWN, extras);
  captureExtras({ items: [{ index: 0, text: '!' }] }, EMPTY_KNOWN, extras);

  const items = extras.items as Record<string, unknown>[];
  assertEquals(items.length, 7);
  assertEquals(Object.keys(items), ['0', '1', '2', '3', '4', '5', '6']);
  assertEquals(items[0], { index: 0, text: 'zero!' });
  assertEquals(items[1], { index: 1.5, text: 'float' });
  assertEquals(items[2], { index: Infinity, text: 'inf' });
  assertEquals(items[3], { index: -Infinity, text: 'ninf' });
  assertEquals(Number.isNaN(items[4].index), true);
  assertEquals(items[4].text, 'nan');
  assertEquals(items[5], { index: -1, text: 'neg' });
  assertEquals(items[6], { index: Number.MAX_SAFE_INTEGER + 1, text: 'unsafe' });
  assertEquals(
    JSON.stringify(items),
    '[{"index":0,"text":"zero!"},{"index":1.5,"text":"float"},{"index":null,"text":"inf"},{"index":null,"text":"ninf"},{"index":null,"text":"nan"},{"index":-1,"text":"neg"},{"index":9007199254740992,"text":"unsafe"}]',
  );
});

test('captureExtras keeps unindexed object arrays separate from indexed slots and preserves empty deltas', () => {
  const filters: Record<string, unknown> = {};
  captureExtras({ prompt_filter_results: [{ prompt_index: 0, safe: true }] }, EMPTY_KNOWN, filters);
  captureExtras({ prompt_filter_results: [] }, EMPTY_KNOWN, filters);
  captureExtras({ prompt_filter_results: [{ prompt_index: 1, safe: true }] }, EMPTY_KNOWN, filters);
  assertEquals(filters.prompt_filter_results, [
    { prompt_index: 0, safe: true },
    { prompt_index: 1, safe: true },
  ]);

  const mixed: Record<string, unknown> = {};
  captureExtras({ items: [{ kind: 'meta' }] }, EMPTY_KNOWN, mixed);
  captureExtras({ items: [{ index: 0, text: 'a' }] }, EMPTY_KNOWN, mixed);
  assertEquals(mixed.items, [
    { index: 0, text: 'a' },
    { kind: 'meta' },
  ]);

  const fromEmpty: Record<string, unknown> = {};
  captureExtras({ items: [] }, EMPTY_KNOWN, fromEmpty);
  captureExtras({ items: [{ index: 100, text: 'only' }] }, EMPTY_KNOWN, fromEmpty);
  assertEquals(fromEmpty.items, [{ index: 100, text: 'only' }]);
});

test('captureExtras preserves own __proto__ keys without mutating prototypes', () => {
  const extras: Record<string, unknown> = {};
  captureExtras(JSON.parse('{"__proto__":{"a":1},"items":[{"index":0,"__proto__":{"x":1}}]}') as Record<string, unknown>, EMPTY_KNOWN, extras);
  captureExtras(JSON.parse('{"__proto__":{"b":2},"items":[{"index":0,"__proto__":{"y":2}}]}') as Record<string, unknown>, EMPTY_KNOWN, extras);

  assertEquals(Object.getPrototypeOf(extras), Object.prototype);
  assertEquals(Object.hasOwn(extras, '__proto__'), true);
  assertEquals(extras['__proto__'], { a: 1, b: 2 });
  const [item] = extras.items as Record<string, unknown>[];
  assertEquals(Object.getPrototypeOf(item), Object.prototype);
  assertEquals(Object.hasOwn(item, '__proto__'), true);
  assertEquals(item['__proto__'], { x: 1, y: 2 });
  assertEquals(JSON.stringify(extras), '{"__proto__":{"a":1,"b":2},"items":[{"index":0,"__proto__":{"x":1,"y":2}}]}');
});

test('captureExtras preserves raw JSON number fields and merges raw-integer indexed arrays', () => {
  const extras: Record<string, unknown> = {};
  captureExtras({
    score: rawJsonNumber('1.0'),
    items: [{ index: rawJsonNumber('0.0'), text: 'hel', weight: rawJsonNumber('1.0') }],
  }, EMPTY_KNOWN, extras);
  captureExtras({
    score: rawJsonNumber('2.0'),
    items: [{ index: rawJsonNumber('0.0'), text: 'lo', weight: rawJsonNumber('2.50') }],
  }, EMPTY_KNOWN, extras);

  assertEquals(isRawNumber(extras.score), true);
  assertEquals(JSON.stringify(extras), '{"score":2.0,"items":[{"index":0.0,"text":"hello","weight":2.50}]}');
});

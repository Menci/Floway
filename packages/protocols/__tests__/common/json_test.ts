import { expect, test } from 'vitest';

import {
  finiteJsonNumberValue,
  isFiniteJsonNumber,
  isJsonObject,
  nonNegativeJsonInteger,
  parseJSONWithRawNumbers,
  parsePartialJSONWithRawNumbers,
} from '../../src/common/json.ts';
import { assert, assertEquals } from '@floway-dev/test-utils';

test('parseJSONWithRawNumbers preserves every number token that would serialize differently', () => {
  const source = '{"safe":9007199254740991,"decimal":1.25,"rounded":0.10000000000000001,"negativeZero":-0,"exponent":1e2,"trailing":1.2300,"large":900719925474099312345,"overflow":1e999}';
  const value = parseJSONWithRawNumbers(source) as Record<string, unknown>;
  const json = JSON as typeof JSON & { isRawJSON: (value: unknown) => boolean };

  assertEquals(value.safe, 9007199254740991);
  assertEquals(value.decimal, 1.25);
  assert(json.isRawJSON(value.rounded));
  assert(json.isRawJSON(value.negativeZero));
  assert(json.isRawJSON(value.exponent));
  assert(json.isRawJSON(value.trailing));
  assert(json.isRawJSON(value.large));
  assert(json.isRawJSON(value.overflow));
  assertEquals(JSON.stringify(value), source);
});

test('parsePartialJSONWithRawNumbers keeps complete source values from an incomplete object', () => {
  const source = String.raw`{"__proto__":{"polluted":true},"text":"\ud800","large":900719925474099312345,"unfinished":`;
  const value = parsePartialJSONWithRawNumbers(source) as Record<string, unknown>;
  const json = JSON as typeof JSON & { isRawJSON: (value: unknown) => boolean };

  assert(Object.hasOwn(value, '__proto__'));
  assertEquals(Object.getPrototypeOf(value), Object.prototype);
  assertEquals((value['__proto__'] as Record<string, unknown>).polluted, true);
  assertEquals((value.text as string).charCodeAt(0), 0xd800);
  assert(json.isRawJSON(value.large));
  assertEquals(value.unfinished, undefined);
  assertEquals(JSON.stringify(value), String.raw`{"__proto__":{"polluted":true},"text":"\ud800","large":900719925474099312345}`);
});

test('isJsonObject rejects JSON.rawJSON values while accepting plain objects', () => {
  const json = JSON as typeof JSON & { rawJSON: (text: string) => unknown };

  expect(isJsonObject(json.rawJSON('1.0'))).toBe(false);
  expect(isJsonObject(json.rawJSON('true'))).toBe(false);
  expect(isJsonObject(json.rawJSON('null'))).toBe(false);
  expect(isJsonObject(json.rawJSON('"text"'))).toBe(false);
  expect(isJsonObject(parseJSONWithRawNumbers('1.0'))).toBe(false);

  expect(isJsonObject({})).toBe(true);
  expect(isJsonObject({ rawJSON: '1.0' })).toBe(true);
  expect(isJsonObject([])).toBe(false);
  expect(isJsonObject(null)).toBe(false);
  expect(isJsonObject(42)).toBe(false);
  expect(isJsonObject('str')).toBe(false);
});

test('numeric JSON helpers handle raw number tokens and reject non-numeric raw JSON', () => {
  const json = JSON as typeof JSON & { rawJSON: (text: string) => unknown };

  expect(isFiniteJsonNumber(json.rawJSON('1.0'))).toBe(true);
  expect(isFiniteJsonNumber(json.rawJSON('1e999'))).toBe(false);
  expect(isFiniteJsonNumber(json.rawJSON('true'))).toBe(false);
  expect(isFiniteJsonNumber(json.rawJSON('"1"'))).toBe(false);

  expect(finiteJsonNumberValue(json.rawJSON('2.50'))).toBe(2.5);
  expect(finiteJsonNumberValue(json.rawJSON('false'))).toBeUndefined();

  expect(nonNegativeJsonInteger(json.rawJSON('3.0'))).toBe(3);
  expect(Object.is(nonNegativeJsonInteger(json.rawJSON('-0')), 0)).toBe(true);
  expect(Object.is(nonNegativeJsonInteger(-0), 0)).toBe(true);
  expect(nonNegativeJsonInteger(json.rawJSON('-1'))).toBeUndefined();
  expect(nonNegativeJsonInteger(json.rawJSON('1.5'))).toBeUndefined();
});

import { test } from 'vitest';

import {
  isJsonNumber,
  isJsonObject,
  isRawNumber,
  jsonInteger,
  jsonNumberText,
  parseJSONWithRawNumbers,
  parsePartialJSONWithRawNumbers,
  rawJsonNumber,
  readFiniteJsonNumber,
  readSafeJsonInteger,
  requireFiniteJsonNumber,
  requireNonNegativeJsonInteger,
  requireSafeJsonInteger,
} from '../src/json.ts';
import { assert, assertEquals, assertThrows } from '@floway-dev/test-utils';

test('parseJSONWithRawNumbers preserves every number token that would serialize differently', () => {
  const source = '{"safe":9007199254740991,"decimal":1.25,"rounded":0.10000000000000001,"negativeZero":-0,"negDecimalZero":-0.0,"subMicro":0.0000001,"exponent":1e2,"trailing":1.2300,"large":900719925474099312345,"overflow":1e999}';
  const value = parseJSONWithRawNumbers(source) as Record<string, unknown>;
  const json = JSON as typeof JSON & { isRawJSON: (value: unknown) => boolean };

  assertEquals(value.safe, 9007199254740991);
  assertEquals(value.decimal, 1.25);
  assert(json.isRawJSON(value.rounded));
  assert(json.isRawJSON(value.negativeZero));
  assert(json.isRawJSON(value.negDecimalZero));
  assert(json.isRawJSON(value.subMicro));
  assert(json.isRawJSON(value.exponent));
  assert(json.isRawJSON(value.trailing));
  assert(json.isRawJSON(value.large));
  assert(json.isRawJSON(value.overflow));
  assertEquals(JSON.stringify(value), source);
});

test('parseJSONWithRawNumbers takes the fast path when suspect tokens only appear inside strings or round-trip identically', () => {
  const source = String.raw`{"quoted":"1.0 -0 1e5 9007199254740993 \"nested\"","escapedSlash":"\\","ints":[0,1,-1,9007199254740991],"floats":[-0.009137,0.000001,1.23456789012345]}`;
  const value = parseJSONWithRawNumbers(source) as Record<string, unknown>;

  assertEquals(value.quoted, '1.0 -0 1e5 9007199254740993 "nested"');
  assertEquals(value.escapedSlash, '\\');
  assertEquals(value.ints, [0, 1, -1, 9007199254740991]);
  assertEquals(value.floats, [-0.009137, 0.000001, 1.23456789012345]);
  assertEquals(JSON.stringify(value), source);
});

test('parseJSONWithRawNumbers handles top-level raw numbers and preserves SyntaxError on invalid JSON', () => {
  const json = JSON as typeof JSON & { isRawJSON: (value: unknown) => boolean };
  const topRaw = parseJSONWithRawNumbers('9007199254740993');
  assert(json.isRawJSON(topRaw));
  assertEquals(JSON.stringify(topRaw), '9007199254740993');

  let threw = false;
  try {
    parseJSONWithRawNumbers('{"broken": 1.}');
  } catch (error) {
    threw = error instanceof SyntaxError;
  }
  assert(threw);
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

test('isJsonObject rejects raw JSON numbers and rawJsonNumber validates numeric tokens', () => {
  const token = rawJsonNumber('1.0');
  assert(isRawNumber(token));
  assert(isJsonNumber(token));
  assert(isJsonNumber(42));
  assertEquals(isJsonNumber('42'), false);
  assertEquals(isJsonObject(token), false);
  assertEquals(isJsonObject({ rawJSON: '1.0' }), true);
  assertEquals(isRawNumber({ rawJSON: '1.0' }), false);

  const json = JSON as typeof JSON & { rawJSON: (text: string) => unknown };
  const rawBool = json.rawJSON('true');
  assertEquals(isRawNumber(rawBool), false);
  assertEquals(isJsonObject(rawBool), false);

  assertEquals(jsonNumberText(42), '42');
  assertEquals(jsonNumberText(token), '1.0');

  for (const invalid of ['true', 'null', '"1"', ' 1', '1.']) {
    let threw = false;
    try {
      rawJsonNumber(invalid);
    } catch (error) {
      threw = error instanceof SyntaxError;
    }
    assert(threw);
  }
});

test('readSafeJsonInteger accepts exact safe integer tokens and rejects sub-ULP fractions and underflow', () => {
  assertEquals(readSafeJsonInteger(0), 0);
  assert(Object.is(readSafeJsonInteger(-0), 0));
  assertEquals(readSafeJsonInteger(9007199254740991), 9007199254740991);
  assertEquals(readSafeJsonInteger(9007199254740992), undefined);
  assertEquals(readSafeJsonInteger(1.5), undefined);
  assertEquals(readSafeJsonInteger(Number.POSITIVE_INFINITY), undefined);

  assert(Object.is(readSafeJsonInteger(rawJsonNumber('-0')), 0));
  assert(Object.is(readSafeJsonInteger(rawJsonNumber('-0.0')), 0));
  assertEquals(readSafeJsonInteger(rawJsonNumber('0.00')), 0);
  assertEquals(readSafeJsonInteger(rawJsonNumber('0e-999999999')), 0);
  assertEquals(readSafeJsonInteger(rawJsonNumber('1.0')), 1);
  assertEquals(readSafeJsonInteger(rawJsonNumber('1e3')), 1000);
  assertEquals(readSafeJsonInteger(rawJsonNumber('1.500e+2')), 150);
  assertEquals(readSafeJsonInteger(rawJsonNumber('9007199254740991.0')), 9007199254740991);
  assertEquals(readSafeJsonInteger(rawJsonNumber(`0.${'0'.repeat(100)}1e101`)), 1);

  assertEquals(readSafeJsonInteger(rawJsonNumber('9007199254740991.4')), undefined);
  assertEquals(readSafeJsonInteger(rawJsonNumber('9007199254740990.6')), undefined);
  assertEquals(readSafeJsonInteger(rawJsonNumber('1.00000000000000000001')), undefined);
  assertEquals(readSafeJsonInteger(rawJsonNumber('1e-400')), undefined);
  assertEquals(readSafeJsonInteger(rawJsonNumber('1e-999999999999999999')), undefined);
  assertEquals(readSafeJsonInteger(rawJsonNumber('9007199254740993')), undefined);
  assertEquals(readSafeJsonInteger(rawJsonNumber('1e400')), undefined);
  assertEquals(readFiniteJsonNumber(rawJsonNumber('1e400')), undefined);
  assertEquals(readFiniteJsonNumber(rawJsonNumber('1.0')), 1);
});

test('jsonInteger matches parseJSONWithRawNumbers canonical representation', () => {
  assertEquals(jsonInteger(9007199254740992n), 9007199254740992);
  const raw = jsonInteger(9007199254740993n);
  assert(isRawNumber(raw));
  assertEquals(JSON.stringify(raw), '9007199254740993');
});

test('require* numeric validators format invalid null-prototype RawJsonNumber tokens without throwing TypeError', () => {
  assertEquals(requireFiniteJsonNumber(rawJsonNumber('1.5'), 'field'), 1.5);
  assertEquals(requireSafeJsonInteger(rawJsonNumber('-1.0'), 'field'), -1);
  assertEquals(requireNonNegativeJsonInteger(rawJsonNumber('0.0'), 'field'), 0);

  assertThrows(() => requireFiniteJsonNumber(rawJsonNumber('1e400'), 'usage.input_tokens'), RangeError, '1e400');
  assertThrows(() => requireSafeJsonInteger(rawJsonNumber('1.5'), 'call.index'), RangeError, '1.5');
  assertThrows(() => requireNonNegativeJsonInteger(rawJsonNumber('-1.0'), 'event.index'), RangeError, '-1.0');
  assertThrows(() => requireNonNegativeJsonInteger(rawJsonNumber('9007199254740993'), 'event.index'), RangeError, '9007199254740993');
  assertThrows(() => requireNonNegativeJsonInteger(Object.create(null), 'event.index'), RangeError, '[object Object]');
});

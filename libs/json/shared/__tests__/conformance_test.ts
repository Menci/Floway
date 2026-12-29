// Industry conformance tests for `@floway-dev/json-shared`:
// - nst/JSONTestSuite (MIT):
//   https://github.com/nst/JSONTestSuite/tree/1ef36fa01286573e846ac449e8683f8833c5b26a
// - tc39/test262 JSON subset (BSD-3-Clause):
//   https://github.com/tc39/test262/tree/3bdf15a6e251c469fea90cc613486b84272785a7/test/built-ins/JSON

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { describe, expect, test } from 'vitest';

import {
  encodeJsonBody,
  isRawNumber,
  jsonByteChunks,
  parseJSONWithRawNumbers,
} from '../src/index.ts';

const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));
const jsonTestSuiteDir = path.join(fixturesDir, 'json-test-suite');
const test262Dir = path.join(fixturesDir, 'test262');

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

const staHarness = fs.readFileSync(path.join(test262Dir, 'harness/sta.js'), 'utf8');
const assertHarness = fs.readFileSync(path.join(test262Dir, 'harness/assert.js'), 'utf8');

// `encodeJsonBody` and `jsonByteChunks` always emit valid JSON bytes for HTTP
// bodies, mapping top-level unserializable JS values (`undefined`, functions,
// symbols, and `toJSON() -> undefined`) to `null` where `JSON.stringify`
// returns JS `undefined`. Nested array/object omission matches ECMA-262.
const TOP_LEVEL_UNDEFINED_STRINGIFY_TESTS = new Set([
  'value-function.js',
  'value-primitive-top-level.js',
  'value-symbol.js',
  'value-tojson-arguments.js',
  'value-tojson-result.js',
]);

const concatChunks = (chunks: Iterable<Uint8Array>): Uint8Array => {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const chunk of chunks) {
    parts.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const listFiles = (dir: string, ext: string): string[] =>
  fs.readdirSync(dir).filter(name => name.endsWith(ext)).sort();

type Test262Assert = {
  (mustBeTrue: unknown, message?: string): void;
  sameValue(actual: unknown, expected: unknown, message?: string): void;
  notSameValue(actual: unknown, unexpected: unknown, message?: string): void;
  throws(expectedErrorConstructor: unknown, func: () => void, message?: string): void;
  _isSameValue(a: unknown, b: unknown): boolean;
};

const createTest262Harness = (): {
  readonly assert: Test262Assert;
  readonly Test262Error: new (message?: string) => Error;
} => {
  const factory = vm.runInThisContext(
    `(function() {\n${staHarness}\n${assertHarness}\nreturn { assert, Test262Error };\n})`,
    { filename: 'test262-harness.js' },
  ) as () => { readonly assert: Test262Assert; readonly Test262Error: new (message?: string) => Error };
  return factory();
};

const runTest262Script = (
  filePath: string,
  fakeJSON: Record<string, unknown>,
  onSameValue?: (
    base: Test262Assert['sameValue'],
    actual: unknown,
    expected: unknown,
    message?: string,
  ) => void,
): void => {
  const code = fs.readFileSync(filePath, 'utf8');
  const { assert, Test262Error } = createTest262Harness();
  if (onSameValue !== undefined) {
    const baseSameValue = assert.sameValue.bind(assert);
    assert.sameValue = (actual, expected, message) => {
      onSameValue(baseSameValue, actual, expected, message);
    };
  }

  // `value-bigint-tojson-receiver.js` defines `BigInt.prototype.toJSON` without
  // `configurable: true`; force configurability so each test cleans up cleanly.
  const scopedObject = new Proxy(Object, {
    get(target, prop, receiver) {
      if (prop === 'defineProperty') {
        return (obj: object, key: PropertyKey, descriptor: PropertyDescriptor) =>
          Object.defineProperty(
            obj,
            key,
            obj === BigInt.prototype ? { ...descriptor, configurable: true } : descriptor,
          );
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });

  const $262 = {
    createRealm: () => ({
      global: vm.runInContext('globalThis', vm.createContext({})) as Record<string, unknown>,
    }),
  };

  const runner = vm.runInThisContext(
    `(function(JSON, Object, $262, assert, Test262Error) {\n${code}\n})`,
    { filename: filePath },
  ) as (
    jsonObj: Record<string, unknown>,
    objectCtor: ObjectConstructor,
    host262: typeof $262,
    assertFn: Test262Assert,
    errCtor: new (message?: string) => Error,
  ) => void;

  try {
    runner(fakeJSON, scopedObject, $262, assert, Test262Error);
  } finally {
    const desc = Object.getOwnPropertyDescriptor(BigInt.prototype, 'toJSON');
    if (desc?.configurable) {
      delete (BigInt.prototype as unknown as { toJSON?: unknown }).toJSON;
    }
  }
};

describe('nst/JSONTestSuite conformance (shared)', () => {
  const parsingDir = path.join(jsonTestSuiteDir, 'test_parsing');
  const transformDir = path.join(jsonTestSuiteDir, 'test_transform');

  test('all 318 test_parsing fixtures match RFC 8259 / V8 JSON.parse and round-trip through encodeJsonBody and jsonByteChunks', () => {
    const files = listFiles(parsingDir, '.json');
    expect(files).toHaveLength(318);

    for (const name of files) {
      const bytes = new Uint8Array(fs.readFileSync(path.join(parsingDir, name)));
      const kind = name[0];

      let utf8Ok = true;
      let text = '';
      try {
        text = strictUtf8Decoder.decode(bytes);
      } catch {
        utf8Ok = false;
      }

      let nativeOk = false;
      let nativeVal: unknown;
      if (utf8Ok) {
        try {
          nativeVal = JSON.parse(text);
          nativeOk = true;
        } catch {
          nativeOk = false;
        }
      }

      let rawOk = false;
      let rawVal: unknown;
      let rawErr: unknown;
      if (utf8Ok) {
        try {
          rawVal = parseJSONWithRawNumbers(text);
          rawOk = true;
        } catch (error) {
          rawErr = error;
        }
      }

      if (kind === 'y') {
        expect(utf8Ok, `${name}: valid UTF-8`).toBe(true);
        expect(rawOk, `${name}: accepted (${String(rawErr)})`).toBe(true);
        const encoded = encodeJsonBody(rawVal);
        const chunked = concatChunks(jsonByteChunks(rawVal));
        expect(chunked, `${name}: jsonByteChunks matches encodeJsonBody`).toEqual(encoded);
        expect(
          JSON.stringify(JSON.parse(textDecoder.decode(encoded))),
          `${name}: re-parsed output matches native JSON.parse`,
        ).toBe(JSON.stringify(nativeVal));
      } else if (kind === 'n') {
        expect(rawOk, `${name}: must reject`).toBe(false);
        if (utf8Ok) {
          expect(rawErr, `${name}: SyntaxError`).toBeInstanceOf(SyntaxError);
        }
      } else {
        expect(rawOk, `${name}: matches V8 JSON.parse`).toBe(nativeOk);
        if (rawOk) {
          const encoded = encodeJsonBody(rawVal);
          expect(concatChunks(jsonByteChunks(rawVal)), `${name}: chunked == encoded`).toEqual(encoded);
          expect(
            JSON.stringify(JSON.parse(textDecoder.decode(encoded))),
            `${name}: i_* round-trip matches native JSON.parse`,
          ).toBe(JSON.stringify(nativeVal));
        }
      }
    }
  });

  test('all 22 test_transform fixtures match V8 JSON.parse and round-trip cleanly', () => {
    const files = listFiles(transformDir, '.json');
    expect(files).toHaveLength(22);

    let utf8ValidCount = 0;
    for (const name of files) {
      let text: string;
      try {
        text = strictUtf8Decoder.decode(new Uint8Array(fs.readFileSync(path.join(transformDir, name))));
      } catch {
        continue;
      }
      utf8ValidCount += 1;
      const nativeVal = JSON.parse(text) as unknown;
      const rawVal = parseJSONWithRawNumbers(text);
      const encoded = encodeJsonBody(rawVal);
      expect(concatChunks(jsonByteChunks(rawVal)), name).toEqual(encoded);
      expect(JSON.stringify(JSON.parse(textDecoder.decode(encoded))), name).toBe(JSON.stringify(nativeVal));
    }
    expect(utf8ValidCount).toBe(19);
  });
});

describe('tc39/test262 JSON conformance (shared)', () => {
  const parseDir = path.join(test262Dir, 'parse');
  const stringifyDir = path.join(test262Dir, 'stringify');
  const rawJsonDir = path.join(test262Dir, 'rawJSON');

  test('all 48 direct test262 JSON.parse tests pass against parseJSONWithRawNumbers', () => {
    const files = listFiles(parseDir, '.js');
    expect(files).toHaveLength(48);

    const origParse = JSON.parse;
    let totalCalls = 0;

    for (const name of files) {
      let fileCalls = 0;
      const fakeJSON: Record<string, unknown> = {
        parse(text: unknown, reviver?: unknown) {
          if (arguments.length > 1) {
            return origParse(text as string, reviver as never) as unknown;
          }
          fileCalls += 1;
          return parseJSONWithRawNumbers(`${text as string}`);
        },
        stringify: JSON.stringify.bind(JSON),
        rawJSON: (JSON as unknown as { rawJSON: unknown }).rawJSON,
        isRawJSON: (JSON as unknown as { isRawJSON: unknown }).isRawJSON,
      };

      runTest262Script(
        path.join(parseDir, name),
        fakeJSON,
        name === 'text-negative-zero.js'
          ? (base, actual, expected, message) => {
              // `parseJSONWithRawNumbers` preserves `-0` as `JSON.rawJSON('-0')`
              // so re-serialization retains the sign bit.
              if (Object.is(expected, -0)) {
                expect(isRawNumber(actual), message).toBe(true);
                if (isRawNumber(actual)) {
                  expect(actual.rawJSON, message).toBe('-0');
                  expect(textDecoder.decode(encodeJsonBody(actual)), message).toBe('-0');
                }
                return;
              }
              base(actual, expected, message);
            }
          : undefined,
      );

      expect(fileCalls, `${name} exercised parseJSONWithRawNumbers`).toBeGreaterThan(0);
      totalCalls += fileCalls;
    }

    expect(totalCalls).toBeGreaterThan(350);
  });

  test('all 30 direct test262 JSON.stringify tests and rawJSON/basic.js pass against encodeJsonBody and jsonByteChunks', () => {
    const entries = [
      ...listFiles(stringifyDir, '.js').map(name => ({ name, filePath: path.join(stringifyDir, name) })),
      ...listFiles(rawJsonDir, '.js').map(name => ({ name, filePath: path.join(rawJsonDir, name) })),
    ];
    expect(entries).toHaveLength(31);

    const origStringify = JSON.stringify;

    const runSuite = (encode: (value: unknown) => Uint8Array): number => {
      let totalCalls = 0;
      for (const { name, filePath } of entries) {
        let fileCalls = 0;
        const fakeJSON: Record<string, unknown> = {
          parse: JSON.parse.bind(JSON),
          stringify(value: unknown, replacer?: unknown, space?: unknown) {
            if (arguments.length > 1) {
              return origStringify(value, replacer as never, space as never);
            }
            fileCalls += 1;
            return textDecoder.decode(encode(value));
          },
          rawJSON: (JSON as unknown as { rawJSON: unknown }).rawJSON,
          isRawJSON: (JSON as unknown as { isRawJSON: unknown }).isRawJSON,
        };

        runTest262Script(
          filePath,
          fakeJSON,
          TOP_LEVEL_UNDEFINED_STRINGIFY_TESTS.has(name)
            ? (base, actual, expected, message) => {
                if (expected === undefined) {
                  expect(actual, `${name}: top-level HTTP body maps undefined to null`).toBe('null');
                  return;
                }
                base(actual, expected, message);
              }
            : undefined,
        );

        expect(fileCalls, `${name} exercised encoder`).toBeGreaterThan(0);
        totalCalls += fileCalls;
      }
      return totalCalls;
    };

    expect(runSuite(encodeJsonBody)).toBeGreaterThan(400);
    expect(runSuite(value => concatChunks(jsonByteChunks(value)))).toBeGreaterThan(400);
  });
});

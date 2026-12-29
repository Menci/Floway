// Industry conformance tests for `@floway-dev/json` (`createJsonSpillStreamParser`
// and `jsonReplayableBody`), sharing verbatim upstream fixtures from
// `libs/json/shared/__tests__/fixtures/`:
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
  createJsonSpillStreamParser,
  jsonReplayableBody,
  JsonStreamParseError,
} from '../src/index.ts';
import { isReplayableBody, readReplayableBody, type ReplayableBody } from '@floway-dev/http';
import {
  encodeJsonBody,
  parseJSONWithRawNumbers,
  type JsonSpillSchema,
} from '@floway-dev/json-shared';
import type { FileStore, FileStoreByteRange } from '@floway-dev/platform';

const fixturesDir = fileURLToPath(new URL('../../shared/__tests__/fixtures', import.meta.url));
const jsonTestSuiteDir = path.join(fixturesDir, 'json-test-suite');
const test262Dir = path.join(fixturesDir, 'test262');

const textEncoder = new TextEncoder();
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

const staHarness = fs.readFileSync(path.join(test262Dir, 'harness/sta.js'), 'utf8');
const assertHarness = fs.readFileSync(path.join(test262Dir, 'harness/assert.js'), 'utf8');

const TOP_LEVEL_UNDEFINED_STRINGIFY_TESTS = new Set([
  'value-function.js',
  'value-primitive-top-level.js',
  'value-symbol.js',
  'value-tojson-arguments.js',
  'value-tojson-result.js',
]);

// Recursive schema allowing every string leaf at any container depth to spill.
const spillAllSchema: JsonSpillSchema = {
  text: true,
  get items() {
    return spillAllSchema;
  },
  fields: new Proxy({} as Record<string, JsonSpillSchema>, {
    getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: spillAllSchema }),
    get: () => spillAllSchema,
  }),
};

class MemoryBlobStore implements FileStore {
  readonly files = new Map<string, Uint8Array>();

  async put(key: string, body: Uint8Array): Promise<void> {
    this.files.set(key, body.slice());
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value.slice());
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.files.set(key, merged);
  }

  async get(key: string, range?: FileStoreByteRange): Promise<Uint8Array | null> {
    const bytes = this.files.get(key);
    if (bytes === undefined) return null;
    return range === undefined
      ? bytes.slice()
      : bytes.slice(range.offset, range.offset + range.length);
  }

  async getStream(key: string, range?: FileStoreByteRange): Promise<ReadableStream<Uint8Array> | null> {
    const bytes = this.files.get(key);
    if (bytes === undefined) return null;
    const copy = range === undefined
      ? bytes.slice()
      : bytes.slice(range.offset, range.offset + range.length);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (copy.byteLength > 0) controller.enqueue(copy);
        controller.close();
      },
    });
  }

  async deleteKeys(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.files.delete(key);
  }
}

const listFiles = (dir: string, ext: string): string[] =>
  fs.readdirSync(dir).filter(name => name.endsWith(ext)).sort();

const streamParseBytes = async (
  bytes: Uint8Array,
  store: FileStore,
  chunkSize: number,
  thresholdBytes: number,
): Promise<unknown> => {
  let seq = 0;
  const parser = createJsonSpillStreamParser({
    fileStore: store,
    allocateFileKey: encoding => `blobs/${seq++}.${encoding === 'base64-binary' ? 'bin' : 'txt'}`,
    spillSchema: spillAllSchema,
    thresholdBytes,
  });
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    await parser.feed(bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize)));
  }
  return await parser.finish();
};

const readBodyExact = async (body: ReplayableBody, label: string): Promise<Uint8Array> => {
  const bytes = await readReplayableBody(body);
  expect(bytes.byteLength, `${label}: contentLength`).toBe(body.contentLength);
  return bytes;
};

type Test262Assert = {
  (mustBeTrue: unknown, message?: string): void;
  sameValue(actual: unknown, expected: unknown, message?: string): void;
  notSameValue(actual: unknown, unexpected: unknown, message?: string): void;
  throws(expectedErrorConstructor: unknown, func: () => void, message?: string): void;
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

describe('nst/JSONTestSuite conformance (streaming parser & lazy encoder)', () => {
  const parsingDir = path.join(jsonTestSuiteDir, 'test_parsing');
  const transformDir = path.join(jsonTestSuiteDir, 'test_transform');

  test('all 318 test_parsing fixtures match RFC 8259 / V8 JSON.parse across inline and forced-spill streaming modes', async () => {
    const files = listFiles(parsingDir, '.json');
    expect(files).toHaveLength(318);

    let spilledFiles = 0;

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
      if (utf8Ok) {
        try {
          JSON.parse(text);
          nativeOk = true;
        } catch {
          nativeOk = false;
        }
      }

      const inlineStep = bytes.byteLength > 2048 ? 4096 : 7;
      const spillStep = bytes.byteLength > 2048 ? 4096 : 1;

      const inlineStore = new MemoryBlobStore();
      let inlineOk = false;
      let inlineVal: unknown;
      let inlineErr: unknown;
      try {
        inlineVal = await streamParseBytes(bytes, inlineStore, inlineStep, 1024 * 1024);
        inlineOk = true;
      } catch (error) {
        inlineErr = error;
      }

      const spillStore = new MemoryBlobStore();
      let spillOk = false;
      let spillVal: unknown;
      let spillErr: unknown;
      try {
        spillVal = await streamParseBytes(bytes, spillStore, spillStep, 1);
        spillOk = true;
      } catch (error) {
        spillErr = error;
      }
      if (spillStore.files.size > 0) spilledFiles += 1;

      if (kind === 'y') {
        expect(inlineOk, `${name} inline: ${String(inlineErr)}`).toBe(true);
        expect(spillOk, `${name} spill: ${String(spillErr)}`).toBe(true);
        const referenceBytes = encodeJsonBody(parseJSONWithRawNumbers(text));
        const inlineBytes = await readBodyExact(jsonReplayableBody(inlineVal, inlineStore), `${name} inline`);
        const spillBytes = await readBodyExact(jsonReplayableBody(spillVal, spillStore), `${name} spill`);
        expect(inlineBytes, `${name}: inline == reference`).toEqual(referenceBytes);
        expect(spillBytes, `${name}: spill == reference`).toEqual(referenceBytes);
      } else if (kind === 'n') {
        expect(inlineOk, `${name}: inline must reject`).toBe(false);
        expect(spillOk, `${name}: spill must reject`).toBe(false);
        expect(inlineErr, `${name}: JsonStreamParseError`).toBeInstanceOf(JsonStreamParseError);
        expect(spillErr, `${name}: JsonStreamParseError`).toBeInstanceOf(JsonStreamParseError);
      } else {
        expect(inlineOk, `${name}: inline matches V8 JSON.parse`).toBe(nativeOk);
        expect(spillOk, `${name}: spill matches V8 JSON.parse`).toBe(nativeOk);
        if (nativeOk) {
          const referenceBytes = encodeJsonBody(parseJSONWithRawNumbers(text));
          expect(
            await readBodyExact(jsonReplayableBody(inlineVal, inlineStore), `${name} inline`),
            `${name}: i_* inline == reference`,
          ).toEqual(referenceBytes);
          expect(
            await readBodyExact(jsonReplayableBody(spillVal, spillStore), `${name} spill`),
            `${name}: i_* spill == reference`,
          ).toEqual(referenceBytes);
        }
      }
    }

    expect(spilledFiles).toBeGreaterThan(70);
  });

  test('all 22 test_transform fixtures match encodeJsonBody(parseJSONWithRawNumbers) under forced spilling', async () => {
    const files = listFiles(transformDir, '.json');
    expect(files).toHaveLength(22);

    let invalidUtf8Rejected = 0;
    for (const name of files) {
      const bytes = new Uint8Array(fs.readFileSync(path.join(transformDir, name)));
      let text: string | null = null;
      try {
        text = strictUtf8Decoder.decode(bytes);
      } catch {
        text = null;
      }
      const store = new MemoryBlobStore();
      if (text === null) {
        await expect(streamParseBytes(bytes, store, 1, 1), name).rejects.toBeInstanceOf(JsonStreamParseError);
        invalidUtf8Rejected += 1;
        continue;
      }
      const parsed = await streamParseBytes(bytes, store, 1, 1);
      const actual = await readBodyExact(jsonReplayableBody(parsed, store), name);
      const expected = encodeJsonBody(parseJSONWithRawNumbers(text));
      expect(actual, name).toEqual(expected);
    }
    expect(invalidUtf8Rejected).toBe(3);
  });
});

describe('tc39/test262 JSON conformance (streaming parser & lazy encoder)', () => {
  const parseDir = path.join(test262Dir, 'parse');
  const stringifyDir = path.join(test262Dir, 'stringify');
  const rawJsonDir = path.join(test262Dir, 'rawJSON');

  test('all 48 direct test262 JSON.parse inputs match V8 JSON.parse through createJsonSpillStreamParser', async () => {
    const files = listFiles(parseDir, '.js');
    expect(files).toHaveLength(48);

    const captured: Array<{ readonly file: string; readonly input: string; readonly nativeOk: boolean }> = [];
    const origParse = JSON.parse;

    for (const name of files) {
      const filePath = path.join(parseDir, name);
      const code = fs.readFileSync(filePath, 'utf8');
      const { assert, Test262Error } = createTest262Harness();
      const fakeJSON = {
        parse(text: unknown, reviver?: unknown) {
          if (arguments.length <= 1 && typeof text === 'string') {
            let ok = false;
            try {
              origParse(text);
              ok = true;
            } catch {
              ok = false;
            }
            captured.push({ file: name, input: text, nativeOk: ok });
          }
          return origParse(text as string, reviver as never) as unknown;
        },
        stringify: JSON.stringify.bind(JSON),
        rawJSON: (JSON as unknown as { rawJSON: unknown }).rawJSON,
        isRawJSON: (JSON as unknown as { isRawJSON: unknown }).isRawJSON,
      };
      const runner = vm.runInThisContext(
        `(function(JSON, assert, Test262Error) {\n${code}\n})`,
        { filename: filePath },
      ) as (jsonObj: typeof fakeJSON, assertFn: Test262Assert, errCtor: new (message?: string) => Error) => void;
      runner(fakeJSON, assert, Test262Error);
    }

    expect(captured.length).toBeGreaterThan(350);

    for (const { file, input, nativeOk } of captured) {
      const store = new MemoryBlobStore();
      let streamOk = false;
      let streamVal: unknown;
      try {
        streamVal = await streamParseBytes(textEncoder.encode(input), store, 3, 1);
        streamOk = true;
      } catch {
        streamOk = false;
      }
      expect(streamOk, `${file}: ${JSON.stringify(input).slice(0, 40)}`).toBe(nativeOk);
      if (nativeOk) {
        const streamed = await readBodyExact(jsonReplayableBody(streamVal, store), file);
        expect(streamed, file).toEqual(encodeJsonBody(parseJSONWithRawNumbers(input)));
      }
    }
  });

  test('all 30 direct test262 JSON.stringify tests and rawJSON/basic.js pass against jsonReplayableBody', async () => {
    const entries = [
      ...listFiles(stringifyDir, '.js').map(name => ({ name, filePath: path.join(stringifyDir, name) })),
      ...listFiles(rawJsonDir, '.js').map(name => ({ name, filePath: path.join(rawJsonDir, name) })),
    ];
    expect(entries).toHaveLength(31);

    const origStringify = JSON.stringify;
    let totalCalls = 0;
    const pendingBodies: Array<{
      readonly file: string;
      readonly body: ReplayableBody;
      readonly expected: unknown;
      readonly message: string | undefined;
    }> = [];

    for (const { name, filePath } of entries) {
      const code = fs.readFileSync(filePath, 'utf8');
      const { assert, Test262Error } = createTest262Harness();
      const baseSameValue = assert.sameValue.bind(assert);
      assert.sameValue = (actual, expected, message) => {
        if (isReplayableBody(actual)) {
          pendingBodies.push({ file: name, body: actual, expected, message });
          return;
        }
        baseSameValue(actual, expected, message);
      };

      let fileCalls = 0;
      const fakeJSON = {
        parse: JSON.parse.bind(JSON),
        stringify(value: unknown, replacer?: unknown, space?: unknown) {
          if (arguments.length > 1) {
            return origStringify(value, replacer as never, space as never);
          }
          fileCalls += 1;
          const body = jsonReplayableBody(value);
          // `value-string-escape-ascii.js` calls `.split()` on the returned
          // string; queue `body` for exact byte/contentLength comparison against
          // the string the script asserts on.
          if (name === 'value-string-escape-ascii.js') {
            const text = textDecoder.decode(encodeJsonBody(value));
            pendingBodies.push({ file: name, body, expected: text, message: undefined });
            return text;
          }
          return body;
        },
        rawJSON: (JSON as unknown as { rawJSON: unknown }).rawJSON,
        isRawJSON: (JSON as unknown as { isRawJSON: unknown }).isRawJSON,
      };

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
        jsonObj: typeof fakeJSON,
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

      expect(fileCalls, `${name} exercised jsonReplayableBody`).toBeGreaterThan(0);
      totalCalls += fileCalls;
    }

    expect(totalCalls).toBeGreaterThan(400);
    expect(pendingBodies.length).toBeGreaterThan(350);

    for (const { file, body, expected, message } of pendingBodies) {
      const actual = textDecoder.decode(await readBodyExact(body, file));
      if (expected === undefined && TOP_LEVEL_UNDEFINED_STRINGIFY_TESTS.has(file)) {
        expect(actual, `${file}: top-level HTTP body maps undefined to null`).toBe('null');
      } else {
        expect(actual, message ?? file).toBe(expected);
      }
    }
  });
});

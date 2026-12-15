import { describe, expect, it } from 'vitest';

import {
  createLazyText,
  encodeHex,
  parseJSONWithRawNumbers,
  type ExternalBlobRef,
} from '../../src/common/index.ts';
import {
  writeValueToHashStream,
  type HashByteSink,
} from '../../src/openai-responses/index.ts';

const textEncoder = new TextEncoder();

const encodeFramedBytes = (
  value: unknown,
  blobTextByKey: ReadonlyMap<string, string> = new Map(),
): Uint8Array => {
  const chunks: Uint8Array[] = [];
  const sink: HashByteSink = {
    writeBytes(bytes: Uint8Array) {
      chunks.push(bytes.slice());
    },
    writeUtf8(text: string) {
      chunks.push(textEncoder.encode(text));
    },
    writeBlob(blob: ExternalBlobRef) {
      const text = blobTextByKey.get(blob.fileKey);
      if (text === undefined) throw new Error(`Missing test blob text for ${blob.fileKey}`);
      chunks.push(textEncoder.encode(text));
    },
  };
  writeValueToHashStream(value, sink);
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

describe('writeValueToHashStream', () => {
  it('encodes all JSON-model value types canonically with key sorting, omitted entries, and raw numbers', () => {
    const left = {
      z: 1,
      a: 2,
      omitted: undefined,
      fn: () => {},
      sym: Symbol('skip'),
      nested: { second: true, first: false, empty: null },
      array: [undefined, Number.NaN, Number.POSITIVE_INFINITY, -0, 1e21, parseJSONWithRawNumbers('1.00'), parseJSONWithRawNumbers('1')],
      unicode: '中文😀\ud800',
      controls: '\u0000\u0007\b\f\n\r\t"\\',
    };
    const right = {
      controls: '\u0000\u0007\b\f\n\r\t"\\',
      unicode: '中文😀\ud800',
      array: [null, null, null, 0, 1e21, parseJSONWithRawNumbers('1.00'), 1],
      nested: { empty: null, first: false, second: true },
      a: 2,
      z: 1,
    };

    expect(encodeFramedBytes(left)).toEqual(encodeFramedBytes(right));
  });

  it('produces strictly injective, collision-free bytes across distinct types, boundaries, and embedded tag bytes', () => {
    const distinctValues: readonly unknown[] = [
      null,
      false,
      true,
      0,
      1,
      parseJSONWithRawNumbers('1.0'),
      '',
      '0',
      '1',
      'null',
      'false',
      'true',
      '\x00',
      '\x04',
      '\x07',
      '\ud800',
      '\ud801',
      '\udc00',
      '\ufffd',
      [],
      {},
      [null],
      [false],
      [''],
      ['\x07'],
      ['ab', 'c'],
      ['a', 'bc'],
      ['a\x00b'],
      ['a', null, 'b'],
      [[1], 2],
      [1, [2]],
      { a: 'b', c: 'd' },
      { a: 'b\x04\x00\x00\x00\x00\x00\x00\x00\x01c\x04\x00\x00\x00\x00\x00\x00\x00\x01d' },
      { a: 1 },
      { a: '1' },
    ];

    const encodedHex = distinctValues.map(value => encodeHex(encodeFramedBytes(value)));
    expect(new Set(encodedHex).size).toBe(distinctValues.length);
  });

  it('emits identical length-prefixed raw UTF-8 bytes for LazyText and equivalent flat strings without JSON escaping', () => {
    const body = 'line1 "quoted" \\ slash\n\u0000\u0007中文😀';
    const bodyBytes = textEncoder.encode(body);
    const blob: ExternalBlobRef = {
      fileKey: 'blob-1',
      encoding: 'utf8',
      rawByteLength: bodyBytes.byteLength,
      textByteLength: bodyBytes.byteLength,
      jsonEscapedByteLength: bodyBytes.byteLength + 10,
      sha256: 'aa'.repeat(32),
    };
    const lazyValue = createLazyText([
      { kind: 'inline', text: 'prefix-\x07-\ud800-' },
      { kind: 'blob', blob },
      { kind: 'inline', text: '-\udc00-suffix\n' },
    ]);
    const flatValue = `prefix-\x07-\ud800-${body}-\udc00-suffix\n`;

    const lazyEncoded = encodeFramedBytes({ text: lazyValue }, new Map([['blob-1', body]]));
    const flatEncoded = encodeFramedBytes({ text: flatValue });
    expect(lazyEncoded).toEqual(flatEncoded);
  });

  it('rejects LazyText chunks with invalid or overflowing textByteLength', () => {
    const badNegative = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'bad-neg',
        encoding: 'utf8',
        rawByteLength: 0,
        textByteLength: -1,
        jsonEscapedByteLength: 0,
        sha256: '00'.repeat(32),
      },
    }]);
    expect(() => encodeFramedBytes(badNegative)).toThrow(RangeError);

    const overflowLazy = createLazyText([
      { kind: 'inline', text: 'ab' },
      {
        kind: 'blob',
        blob: {
          fileKey: 'bad-overflow',
          encoding: 'utf8',
          rawByteLength: Number.MAX_SAFE_INTEGER,
          textByteLength: Number.MAX_SAFE_INTEGER,
          jsonEscapedByteLength: Number.MAX_SAFE_INTEGER,
          sha256: '00'.repeat(32),
        },
      },
    ]);
    expect(() => encodeFramedBytes(overflowLazy)).toThrow(RangeError);
  });
});

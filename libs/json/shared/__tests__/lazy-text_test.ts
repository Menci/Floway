import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import {
  canonicalBase64DecodedByteLength,
  concatTextValues,
  containsLazyText,
  createLazyText,
  encodeBase64,
  isJsonObject,
  isLazyText,
  isTextValue,
  isTextValueNonEmpty,
  lazy,
  LazyTextBlobError,
  readLazyBase64Prefix,
  readLazyBinaryBytes,
  unspillAllLazyText,
  unspillLazyFields,
  unspillLazyText,
  matchInlineDataUrlPrefix,
  parseJSONWithRawNumbers,
  strictBinaryLazyBase64DecodedByteLength,
  type ExternalBlobRef,
  type LazyText,
  type LazyTextBlobByteRange,
  type LazyTextBlobStore,
  type UnspilledText,
  type TextValue,
} from '../src/index.ts';

const textEncoder = new TextEncoder();

const jsonEscapedByteLength = (text: string): number =>
  textEncoder.encode(JSON.stringify(text).slice(1, -1)).byteLength;

const makeUtf8Blob = (fileKey: string, text: string): { blob: ExternalBlobRef; bytes: Uint8Array } => {
  const bytes = textEncoder.encode(text);
  return {
    bytes,
    blob: {
      fileKey,
      encoding: 'utf8',
      rawByteLength: bytes.byteLength,
      textByteLength: bytes.byteLength,
      jsonEscapedByteLength: jsonEscapedByteLength(text),
    },
  };
};

const makeBase64Blob = (fileKey: string, raw: Uint8Array): { blob: ExternalBlobRef; base64: string } => {
  const base64 = encodeBase64(raw);
  return {
    base64,
    blob: {
      fileKey,
      encoding: 'base64-binary',
      rawByteLength: raw.byteLength,
      textByteLength: base64.length,
      jsonEscapedByteLength: base64.length,
    },
  };
};

const makeStore = (entries: ReadonlyArray<readonly [string, Uint8Array]>): {
  store: LazyTextBlobStore;
  getSpy: ReturnType<typeof vi.fn<(key: string) => Promise<Uint8Array | null>>>;
} => {
  const map = new Map(entries);
  const getSpy = vi.fn(async (key: string) => map.get(key) ?? null);
  const getStream = async (key: string): Promise<ReadableStream<Uint8Array> | null> => {
    const bytes = map.get(key);
    if (bytes === undefined) return null;
    let remaining: Uint8Array | null = bytes.slice();
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (remaining !== null && remaining.byteLength > 0) controller.enqueue(remaining);
        remaining = null;
        controller.close();
      },
      cancel() {
        remaining = null;
      },
    }, { highWaterMark: 0 });
  };
  return {
    store: { get: getSpy, getStream },
    getSpy,
  };
};

describe('LazyText pure-data rope', () => {
  it('normalizes inline chunks and collapses blob-free values to plain strings', async () => {
    expect(createLazyText([])).toBe('');
    expect(createLazyText([{ kind: 'inline', text: '' }])).toBe('');
    expect(createLazyText([
      { kind: 'inline', text: 'hel' },
      { kind: 'inline', text: '' },
      { kind: 'inline', text: 'lo' },
    ])).toBe('hello');

    const { blob } = makeUtf8Blob('blob-1', 'world');
    const lazy = createLazyText([
      { kind: 'inline', text: '' },
      { kind: 'inline', text: 'a' },
      { kind: 'inline', text: 'b' },
      { kind: 'blob', blob },
      { kind: 'inline', text: '' },
      { kind: 'inline', text: 'c' },
      { kind: 'inline', text: 'd' },
    ]);

    expect(isLazyText(lazy)).toBe(true);
    expect(isTextValue(lazy)).toBe(true);
    expect(isJsonObject(lazy)).toBe(false);
    expect(isTextValueNonEmpty(lazy)).toBe(true);
    expect(Object.keys(lazy as LazyText)).toEqual(['chunks']);
    expect(Object.prototype.toString.call(lazy)).toBe('[object LazyText]');
    expect(() => JSON.stringify(lazy)).toThrow(TypeError);
    expect(() => JSON.stringify({ nested: [lazy] })).toThrow(TypeError);
    expect(() => Response.json({ nested: lazy })).toThrow(TypeError);
    expect(() => String(lazy)).toThrow(TypeError);
    expect(() => `${lazy as unknown as string}`).toThrow(TypeError);
    expect((lazy as LazyText).chunks).toEqual([
      { kind: 'inline', text: 'ab' },
      { kind: 'blob', blob },
      { kind: 'inline', text: 'cd' },
    ]);
  });

  it('assembles strings and LazyText ropes via concatTextValues and lazy tagged templates without loading blobs', async () => {
    expect(concatTextValues()).toBe('');
    expect(concatTextValues('foo', 'bar')).toBe('foobar');
    expect(lazy`plain literal`).toBe('plain literal');
    expect(lazy`prefix-${'mid'}-suffix`).toBe('prefix-mid-suffix');
    expect(isLazyText(lazy`prefix-${'mid'}-suffix`)).toBe(false);

    const { blob } = makeUtf8Blob('blob-concat', 'payload');
    const middle = createLazyText([{ kind: 'blob', blob }]) as LazyText;
    const wrapped = concatTextValues('<external_tool>', middle, '</external_tool>');
    const templated = lazy`<external_tool>${middle}</external_tool>`;

    expect(isLazyText(wrapped)).toBe(true);
    expect((wrapped as LazyText).chunks).toEqual([
      { kind: 'inline', text: '<external_tool>' },
      { kind: 'blob', blob },
      { kind: 'inline', text: '</external_tool>' },
    ]);
    expect(isLazyText(templated)).toBe(true);
    expect((templated as LazyText).chunks).toEqual((wrapped as LazyText).chunks);
    expect((lazy`data:${'image/png'};base64,${middle}` as LazyText).chunks).toEqual([
      { kind: 'inline', text: 'data:image/png;base64,' },
      { kind: 'blob', blob },
    ]);
  });

  it('matches inline base64 data URL prefixes without loading blob payloads', async () => {
    const raw = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const { blob } = makeBase64Blob('img-1', raw);
    const dataUrl = createLazyText([
      { kind: 'inline', text: 'data:image/png;base64,' },
      { kind: 'blob', blob },
    ]);

    const match = matchInlineDataUrlPrefix(dataUrl);
    expect(match).not.toBeNull();
    expect(match?.header).toBe('data:image/png;base64,');
    expect(match?.mimeType).toBe('image/png');
    expect(isLazyText(match?.rest)).toBe(true);

    expect(matchInlineDataUrlPrefix('https://example.com/a.png')).toBeNull();
    expect(matchInlineDataUrlPrefix(createLazyText([{ kind: 'blob', blob }]))).toBeNull();
  });

  it('unspills utf8 and base64-binary blobs, deduplicates repeated keys, preserves untouched references and JSON.rawJSON, and fails fast on missing/corrupt blobs', async () => {
    const utf8Text = 'hello "world"\n中文😀';
    const pngBytes = new Uint8Array(96);
    for (let i = 0; i < pngBytes.length; i++) pngBytes[i] = i & 0xff;

    const utf8Entry = makeUtf8Blob('k-utf8', utf8Text);
    const b64Entry = makeBase64Blob('k-b64', pngBytes);
    const lazyUtf8 = createLazyText([
      { kind: 'inline', text: '<tag>' },
      { kind: 'blob', blob: utf8Entry.blob },
      { kind: 'inline', text: '</tag>' },
    ]) as LazyText;
    const lazyImg = createLazyText([
      { kind: 'inline', text: 'data:image/png;base64,' },
      { kind: 'blob', blob: b64Entry.blob },
    ]) as LazyText;

    const { store, getSpy } = makeStore([
      ['k-utf8', utf8Entry.bytes],
      ['k-b64', pngBytes],
    ]);

    expect(await unspillLazyText('plain', undefined)).toBe('plain');
    await expect(unspillLazyText(lazyUtf8, undefined)).rejects.toThrow('Cannot unspill LazyText without a fileStore');
    expect(await unspillLazyText(lazyUtf8, store)).toBe(`<tag>${utf8Text}</tag>`);
    expect(await unspillLazyText(lazyImg, store)).toBe(`data:image/png;base64,${b64Entry.base64}`);

    // Untouched value returns exact reference without calling store.get or requiring a store.
    getSpy.mockClear();
    const rawBytes = new Uint8Array([1, 2, 3, 4]);
    const plain = { untouched: { a: [1, 'two', parseJSONWithRawNumbers('1.00'), rawBytes] } };
    expect(containsLazyText(plain)).toBe(false);
    expect(await unspillAllLazyText(plain, undefined)).toBe(plain);
    expect(await unspillAllLazyText(plain, store)).toBe(plain);
    expect(getSpy).toHaveBeenCalledTimes(0);

    // Deduplicates repeated references to the same blob key within one call and keeps untouched sibling references.
    const untouchedSibling = { keep: true, rawNum: parseJSONWithRawNumbers('1e25'), bytes: rawBytes };
    const tree = {
      untouchedSibling,
      first: lazyImg,
      second: lazyImg,
      wrapped: [lazyUtf8],
    };
    await expect(unspillAllLazyText(tree, undefined)).rejects.toThrow('Cannot unspill LazyText without a fileStore');
    const resolved = await unspillAllLazyText(tree, store);
    expect(resolved.untouchedSibling).toBe(untouchedSibling);
    expect(resolved.untouchedSibling.bytes).toBe(rawBytes);
    expect(resolved.first).toBe(`data:image/png;base64,${b64Entry.base64}`);
    expect(resolved.second).toBe(`data:image/png;base64,${b64Entry.base64}`);
    expect(resolved.wrapped).toEqual([`<tag>${utf8Text}</tag>`]);
    expect(getSpy).toHaveBeenCalledTimes(2);

    // Sharing a blobCache across sequential unspillAllLazyText calls reuses resolved blobs with 0 extra reads.
    getSpy.mockClear();
    const sharedCache = new Map<string, Promise<string>>();
    expect(await unspillAllLazyText(tree, store, sharedCache)).toEqual(resolved);
    expect(await unspillAllLazyText(lazyUtf8, undefined, sharedCache)).toBe(`<tag>${utf8Text}</tag>`);
    expect(getSpy).toHaveBeenCalledTimes(2);

    expectTypeOf<UnspilledText<[LazyText, number, Uint8Array]>>()
      .toEqualTypeOf<[string, number, Uint8Array]>();
    expectTypeOf<UnspilledText<readonly [TextValue, boolean]>>()
      .toEqualTypeOf<readonly [string, boolean]>();

    const emptyStore = makeStore([]).store;
    await expect(unspillLazyText(lazyUtf8, emptyStore)).rejects.toThrow('missing');

    const invalidUtf8Bytes = new Uint8Array([0xff, 0xfe, 0x80, 0xc0]);
    const invalidUtf8Lazy = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'k-invalid-utf8',
        encoding: 'utf8',
        rawByteLength: invalidUtf8Bytes.byteLength,
        textByteLength: invalidUtf8Bytes.byteLength,
        jsonEscapedByteLength: invalidUtf8Bytes.byteLength,
      },
    }]) as LazyText;
    const invalidUtf8Store = makeStore([['k-invalid-utf8', invalidUtf8Bytes]]).store;
    await expect(unspillLazyText(invalidUtf8Lazy, invalidUtf8Store)).rejects.toThrow(TypeError);
  });

  it('unspills only matched fields and subtrees via unspillLazyFields while preserving unmatched LazyText and untouched references', async () => {
    const imgBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const textEntry = makeUtf8Blob('k-text', 'keep-lazy');
    const imgEntry = makeBase64Blob('k-img', imgBytes);
    const lazyText = createLazyText([{ kind: 'blob', blob: textEntry.blob }]) as LazyText;
    const lazyImg = lazy`data:image/png;base64,${createLazyText([{ kind: 'blob', blob: imgEntry.blob }])}` as LazyText;

    const { store, getSpy } = makeStore([
      ['k-text', textEntry.bytes],
      ['k-img', imgBytes],
    ]);

    const untouchedItem = { type: 'message', content: [{ type: 'input_text', text: lazyText }] };
    const payload = {
      tools: [{ type: 'image_generation', input_image_mask: { image_url: lazyImg } }],
      input: [
        untouchedItem,
        { type: 'input_image', image_url: lazyImg },
      ],
    };

    // No match returns exact reference without requiring a fileStore.
    expect(await unspillLazyFields(payload, undefined, () => false)).toBe(payload);

    // Matching a LazyText without a fileStore throws explicitly.
    await expect(
      unspillLazyFields(payload, undefined, (parent, key) => parent.type === 'input_image' && key === 'image_url'),
    ).rejects.toThrow('Cannot unspill LazyText without a fileStore');

    // Loading matched leaf + matched subtree deduplicates shared blob reads and leaves untouched branches alone.
    const loaded = await unspillLazyFields(
      payload,
      store,
      (parent, key) =>
        (parent.type === 'input_image' && key === 'image_url')
        || (parent.type === 'image_generation' && key === 'input_image_mask'),
    );
    expect(loaded).not.toBe(payload);
    expect(loaded.input[0]).toBe(untouchedItem);
    expect(isLazyText(untouchedItem.content[0]!.text)).toBe(true);
    expect(loaded.input[1]).toEqual({ type: 'input_image', image_url: `data:image/png;base64,${imgEntry.base64}` });
    expect(loaded.tools[0]!.input_image_mask.image_url).toBe(`data:image/png;base64,${imgEntry.base64}`);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledWith('k-img');
  });

  it('computes canonicalBase64DecodedByteLength and strictBinaryLazyBase64DecodedByteLength without reading blobs and rejects ambiguous or malformed layouts', async () => {
    expect(canonicalBase64DecodedByteLength('')).toBe(0);
    expect(canonicalBase64DecodedByteLength('AAAA')).toBe(3);
    expect(canonicalBase64DecodedByteLength('AAA=')).toBe(2);
    expect(canonicalBase64DecodedByteLength('AA==')).toBe(1);
    expect(canonicalBase64DecodedByteLength('ABC')).toBeNull();
    expect(canonicalBase64DecodedByteLength('A===')).toBeNull();
    expect(canonicalBase64DecodedByteLength('AA==AAAA')).toBeNull();
    expect(canonicalBase64DecodedByteLength('A=AA')).toBeNull();

    for (const byteLen of [0, 1, 2, 3]) {
      const raw = new Uint8Array(byteLen);
      for (let i = 0; i < byteLen; i += 1) raw[i] = (i * 7 + 3) & 0xff;
      const { blob } = makeBase64Blob(`len-${byteLen}`, raw);
      const lazy = createLazyText([{ kind: 'blob', blob }]) as LazyText;
      expect(canonicalBase64DecodedByteLength(lazy)).toBe(byteLen);
      expect(strictBinaryLazyBase64DecodedByteLength(lazy)).toBe(byteLen);
    }

    const zeroBytes = makeBase64Blob('b-0', new Uint8Array(0));
    const sixBytes = makeBase64Blob('b-6', new Uint8Array([1, 2, 3, 4, 5, 6]));
    const twoBytes = makeBase64Blob('b-2', new Uint8Array([7, 8]));
    const oneByte = makeBase64Blob('b-1', new Uint8Array([9]));
    const utf8Chunk = makeUtf8Blob('u-4', 'AAAA');

    // Multi-chunk with base64-binary tail or inline tail.
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'inline', text: 'AAAA' },
      { kind: 'blob', blob: twoBytes.blob },
    ]))).toBe(5);
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'inline', text: 'AAA' },
      { kind: 'blob', blob: sixBytes.blob },
      { kind: 'inline', text: '=' },
    ]))).toBe(8);
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'inline', text: 'AAA' },
      { kind: 'blob', blob: twoBytes.blob },
      { kind: 'inline', text: '=' },
    ]))).toBe(4);
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'blob', blob: utf8Chunk.blob },
      { kind: 'inline', text: 'AA==' },
    ]))).toBe(4);

    // Interior '=' in final inline chunk and corrupt 0-length base64-binary blob -> null.
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'blob', blob: sixBytes.blob },
      { kind: 'inline', text: 'AA==AAAA' },
    ]))).toBeNull();
    const corruptZeroTextBlob: ExternalBlobRef = {
      ...zeroBytes.blob,
      rawByteLength: 5,
      textByteLength: 0,
      jsonEscapedByteLength: 0,
    };
    expect(canonicalBase64DecodedByteLength(createLazyText([{ kind: 'blob', blob: corruptZeroTextBlob }]))).toBeNull();

    // Ambiguous utf8 tail, interior padding, triple '=', or unaligned length -> null.
    expect(canonicalBase64DecodedByteLength(createLazyText([{ kind: 'blob', blob: utf8Chunk.blob }]))).toBeNull();
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'blob', blob: utf8Chunk.blob },
      { kind: 'inline', text: '=' },
    ]))).toBeNull();
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'blob', blob: twoBytes.blob },
      { kind: 'inline', text: 'AAAA' },
    ]))).toBeNull();
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'inline', text: 'AAA' },
      { kind: 'blob', blob: oneByte.blob },
      { kind: 'inline', text: '=' },
    ]))).toBeNull();
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'inline', text: 'AA==' },
      { kind: 'blob', blob: sixBytes.blob },
    ]))).toBeNull();
    expect(canonicalBase64DecodedByteLength(createLazyText([
      { kind: 'inline', text: 'A' },
      { kind: 'blob', blob: sixBytes.blob },
    ]))).toBeNull();

    // Strict untrusted LazyText helper rejects utf8 blobs, non-canonical inline chars,
    // and invalid padding bits even when followed by a trailing 0-byte blob.
    expect(strictBinaryLazyBase64DecodedByteLength(createLazyText([
      { kind: 'inline', text: 'AA==' },
      { kind: 'blob', blob: zeroBytes.blob },
    ]) as LazyText)).toBe(1);
    expect(strictBinaryLazyBase64DecodedByteLength(createLazyText([
      { kind: 'inline', text: 'AB==' },
      { kind: 'blob', blob: zeroBytes.blob },
    ]) as LazyText)).toBeNull();
    expect(strictBinaryLazyBase64DecodedByteLength(createLazyText([
      { kind: 'blob', blob: utf8Chunk.blob },
      { kind: 'inline', text: 'AA==' },
    ]) as LazyText)).toBeNull();
    expect(strictBinaryLazyBase64DecodedByteLength(createLazyText([
      { kind: 'inline', text: 'AA A' },
      { kind: 'blob', blob: sixBytes.blob },
    ]) as LazyText)).toBeNull();
  });

  it('reads base64 prefixes via ranged blob gets, reads binary blobs without re-encoding, and wraps store errors in LazyTextBlobError', async () => {
    const raw = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
    const binBlob: ExternalBlobRef = {
      fileKey: 'bin/img',
      encoding: 'base64-binary',
      rawByteLength: raw.byteLength,
      textByteLength: Math.ceil(raw.byteLength / 3) * 4,
      jsonEscapedByteLength: Math.ceil(raw.byteLength / 3) * 4,
    };
    const utf8B64 = makeUtf8Blob('utf8/b64', encodeBase64(raw.subarray(3)));
    const blobs = new Map<string, Uint8Array>([
      [binBlob.fileKey, raw],
      [utf8B64.blob.fileKey, utf8B64.bytes],
    ]);

    const calls: Array<{ readonly key: string; readonly range: LazyTextBlobByteRange | undefined }> = [];
    const store: LazyTextBlobStore = {
      async get(key, range) {
        calls.push({ key, range });
        if (key === 'boom') throw new Error('storage down');
        const value = blobs.get(key) ?? null;
        if (value === null || range === undefined) return value;
        return value.subarray(range.offset, range.offset + range.length);
      },
      async getStream() {
        return null;
      },
    };

    const single = createLazyText([{ kind: 'blob', blob: binBlob }]) as LazyText;
    expect(await readLazyBase64Prefix(single, 8, store)).toEqual(raw.subarray(0, 8));
    expect(calls).toEqual([{ key: 'bin/img', range: { offset: 0, length: 8 } }]);

    expect(await readLazyBinaryBytes(single, store)).toEqual(raw);

    // Mixed inline + utf8 blob prefix decodes across chunk boundaries via ranged read.
    const mixed = createLazyText([
      { kind: 'inline', text: encodeBase64(raw.subarray(0, 3)) },
      { kind: 'blob', blob: utf8B64.blob },
    ]) as LazyText;
    expect(await readLazyBase64Prefix(mixed, 8, store)).toEqual(raw.subarray(0, 8));

    // Missing blob, missing store, and storage rejection all throw LazyTextBlobError.
    const missing = createLazyText([{ kind: 'blob', blob: { ...binBlob, fileKey: 'missing' } }]) as LazyText;
    await expect(readLazyBase64Prefix(missing, 8, store)).rejects.toBeInstanceOf(LazyTextBlobError);
    await expect(readLazyBase64Prefix(single, 8, undefined)).rejects.toBeInstanceOf(LazyTextBlobError);
    const boom = createLazyText([{ kind: 'blob', blob: { ...binBlob, fileKey: 'boom' } }]) as LazyText;
    await expect(readLazyBinaryBytes(boom, store)).rejects.toBeInstanceOf(LazyTextBlobError);
  });
});

import { describe, expect, test } from 'vitest';

import {
  createJsonSpillStreamParser,
  jsonReplayableBody,
  JsonStreamParseError,
} from '../src/index.ts';
import { readReplayableBody } from '@floway-dev/http';
import {
  encodeBase64,
  isLazyText,
  isRawNumber,
  jsonNumberText,
  parseJSONWithRawNumbers,
  unspillLazyText,
  type ExternalBlobTextHasher,
  type LazyText,
  type MaybeRaw,
} from '@floway-dev/json-shared';
import { PackFileStore, type FileStore, type FileStoreByteRange } from '@floway-dev/platform';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

class SpyMemoryFileStore implements FileStore {
  readonly files = new Map<string, Uint8Array>();
  getCalls = 0;
  getStreamCalls = 0;
  putStreamCalls = 0;

  async put(key: string, body: Uint8Array): Promise<void> {
    this.files.set(key, body.slice());
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
    this.putStreamCalls += 1;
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
    this.getCalls += 1;
    const bytes = this.files.get(key);
    if (bytes === undefined) return null;
    return range === undefined
      ? bytes.slice()
      : bytes.slice(range.offset, range.offset + range.length);
  }

  async getStream(key: string, range?: FileStoreByteRange): Promise<ReadableStream<Uint8Array> | null> {
    this.getStreamCalls += 1;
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

const fnv1aUpdate = (state: bigint, bytes: Uint8Array): bigint => {
  let h = state;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    h = BigInt.asUintN(64, (h ^ BigInt(bytes[i]!)) * 0x100000001b3n);
  }
  return h;
};

const makeTextHasherFactory = (): (() => ExternalBlobTextHasher) => () => {
  let state = 0xcbf29ce484222325n;
  return {
    updateUtf8(text: string): void {
      state = fnv1aUpdate(state, textEncoder.encode(text));
    },
    updateBytes(bytes: Uint8Array): void {
      state = fnv1aUpdate(state, bytes);
    },
    digest(): string {
      return `fnv1a:${state.toString(16).padStart(16, '0')}`;
    },
  };
};

const parseInChunks = async (
  raw: Uint8Array | string,
  chunkSize: number,
  options: Parameters<typeof createJsonSpillStreamParser>[0],
): Promise<unknown> => {
  const bytes = typeof raw === 'string' ? textEncoder.encode(raw) : raw;
  const parser = createJsonSpillStreamParser(options);
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    await parser.feed(bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize)));
  }
  return await parser.finish();
};

const deterministicBytes = (length: number): Uint8Array => {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = (i * 131 + 17) & 0xff;
  }
  return out;
};

describe('createJsonSpillStreamParser', () => {
  test('matches parseJSONWithRawNumbers on numbers, escapes, surrogates, and __proto__', async () => {
    const fileStore = new SpyMemoryFileStore();
    let blobCount = 0;
    const json = '{"__proto__":{"polluted":true},"big":9007199254740993,"negZero":-0,"trail":1.50,"exp":1e25,"ok":42,"bools":[true,false,null],"escaped":"line1\\n\\t\\"quote\\"\\\\\\u0041\\uD83D\\uDE00"}';

    const parsed = await parseInChunks(json, 7, {
      fileStore,
      allocateFileKey: () => `blobs/${blobCount++}.bin`,
      spillSchema: { fields: { escaped: true } },
      thresholdBytes: 1024,
    }) as Record<string, unknown>;

    expect(fileStore.files.size).toBe(0);
    expect(blobCount).toBe(0);
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true);
    expect(isRawNumber(parsed.big)).toBe(true);
    expect(jsonNumberText(parsed.big as MaybeRaw<number>)).toBe('9007199254740993');
    expect(isRawNumber(parsed.negZero)).toBe(true);
    expect(jsonNumberText(parsed.negZero as MaybeRaw<number>)).toBe('-0');
    expect(isRawNumber(parsed.trail)).toBe(true);
    expect(jsonNumberText(parsed.trail as MaybeRaw<number>)).toBe('1.50');
    expect(parsed.ok).toBe(42);
    expect(parsed.escaped).toBe('line1\n\t"quote"\\A\u{1F600}');

    const reference = parseJSONWithRawNumbers(json) as Record<string, unknown>;
    expect(textDecoder.decode(await readReplayableBody(jsonReplayableBody(parsed, fileStore))))
      .toBe(textDecoder.decode(await readReplayableBody(jsonReplayableBody(reference))));
  });

  test('streams spilled fields through PackFileStore into one pack object and replays sequentially with a single underlying getStream', async () => {
    const underlying = new SpyMemoryFileStore();
    let packCount = 0;
    let virtualCount = 0;
    const packStore = new PackFileStore({
      underlying,
      allocatePackFileKey: async () => `pack/${packCount++}.pack`,
      virtualKeyPrefix: 'virtual/',
    });
    const pngBytes = deterministicBytes(307); // non-multiple of 3 -> exercises canonical padding `=`
    const rawBytes = deterministicBytes(300);
    const dataUrl = `data:image/png;base64,${encodeBase64(pngBytes)}`;
    const rawBase64 = encodeBase64(rawBytes);
    const json = JSON.stringify({
      image_url: dataUrl,
      source: { type: 'base64', data: rawBase64 },
      small: 'stays inline',
    });

    const parsed = await parseInChunks(json, 19, {
      fileStore: packStore,
      allocateFileKey: encoding =>
        `virtual/${virtualCount++}.${encoding === 'base64-binary' ? 'bin' : 'txt'}`,
      spillSchema: {
        fields: {
          image_url: true,
          source: { fields: { data: true } },
          small: true,
        },
      },
      createTextHasher: makeTextHasherFactory(),
      thresholdBytes: 128,
    }) as { image_url: LazyText; source: { data: LazyText }; small: string };
    await packStore.commit();

    expect(underlying.putStreamCalls).toBe(1);
    expect(parsed.small).toBe('stays inline');

    expect(isLazyText(parsed.image_url)).toBe(true);
    expect(parsed.image_url.chunks).toHaveLength(2);
    expect(parsed.image_url.chunks[0]).toEqual({ kind: 'inline', text: 'data:image/png;base64,' });
    const imgChunk = parsed.image_url.chunks[1]!;
    expect(imgChunk.kind).toBe('blob');
    if (imgChunk.kind === 'blob') {
      expect(imgChunk.blob.fileKey).toBe('virtual/0.bin');
      expect(imgChunk.blob.encoding).toBe('base64-binary');
      expect(imgChunk.blob.rawByteLength).toBe(pngBytes.byteLength);
      expect(imgChunk.blob.textByteLength).toBe(encodeBase64(pngBytes).length);
      expect(imgChunk.blob.jsonEscapedByteLength).toBe(encodeBase64(pngBytes).length);
      expect(imgChunk.blob.textHash).toBe(
        `fnv1a:${fnv1aUpdate(0xcbf29ce484222325n, textEncoder.encode(encodeBase64(pngBytes))).toString(16).padStart(16, '0')}`,
      );
    }

    expect(isLazyText(parsed.source.data)).toBe(true);
    expect(parsed.source.data.chunks).toHaveLength(1);
    const rawChunk = parsed.source.data.chunks[0]!;
    expect(rawChunk.kind).toBe('blob');
    if (rawChunk.kind === 'blob') {
      expect(rawChunk.blob.fileKey).toBe('virtual/1.bin');
    }

    expect(await unspillLazyText(parsed.image_url, packStore)).toBe(dataUrl);
    expect(await unspillLazyText(parsed.source.data, packStore)).toBe(rawBase64);
    expect(textDecoder.decode(await readReplayableBody(jsonReplayableBody(parsed, packStore)))).toBe(json);
    expect(underlying.getStreamCalls).toBe(1);
    await packStore.close();
  });

  test('uses zero-reread rope chunking on late non-canonical base64 (newline, bad padding, post-padding, unpadded tail)', async () => {
    const fileStore = new SpyMemoryFileStore();
    let blobCount = 0;
    const prefix = encodeBase64(deterministicBytes(150));
    const suffix = encodeBase64(deterministicBytes(150));
    const cases = {
      withNewline: `data:image/png;base64,${prefix}\n${suffix}`,
      postPadding: `data:image/png;base64,${encodeBase64(deterministicBytes(151))}EXTRA_TAIL_${'x'.repeat(200)}`,
      unpaddedTail: `data:image/png;base64,${prefix}AB`,
      nonZeroPadBits: `data:image/png;base64,${prefix}AB==`,
    };
    const json = JSON.stringify(cases);

    const parsed = await parseInChunks(json, 23, {
      fileStore,
      allocateFileKey: encoding => `blobs/${blobCount++}.${encoding === 'base64-binary' ? 'bin' : 'txt'}`,
      spillSchema: {
        fields: {
          withNewline: true,
          postPadding: true,
          unpaddedTail: true,
          nonZeroPadBits: true,
        },
      },
      thresholdBytes: 128,
    }) as Record<string, LazyText>;

    expect(fileStore.getCalls).toBe(0);
    expect(fileStore.getStreamCalls).toBe(0);

    for (const [key, expected] of Object.entries(cases)) {
      const value = parsed[key]!;
      expect(isLazyText(value)).toBe(true);
      expect(value.chunks.length).toBeGreaterThanOrEqual(2);
      expect(await unspillLazyText(value, fileStore)).toBe(expected);
    }

    const roundTripped = textDecoder.decode(await readReplayableBody(jsonReplayableBody(parsed, fileStore)));
    expect(roundTripped).toBe(json);
  });

  test('uses zero-reread rope chunking for lone UTF-16 surrogates in both utf8 and base64 modes', async () => {
    const fileStore = new SpyMemoryFileStore();
    let blobCount = 0;
    const utf8Prefix = 'hello "world" \\ line\n'.repeat(20);
    const utf8Suffix = 'after-surrogate '.repeat(20);
    const base64Prefix = encodeBase64(deterministicBytes(150));
    const json = `{"utf8":${JSON.stringify(utf8Prefix).slice(0, -1)}\\uD800${JSON.stringify(utf8Suffix).slice(1)},"b64":"data:image/png;base64,${base64Prefix}\\uDC00${'z'.repeat(200)}"}`;

    const parsed = await parseInChunks(json, 17, {
      fileStore,
      allocateFileKey: encoding => `blobs/${blobCount++}.${encoding === 'base64-binary' ? 'bin' : 'txt'}`,
      spillSchema: { fields: { utf8: true, b64: true } },
      thresholdBytes: 128,
    }) as { utf8: LazyText; b64: LazyText };

    expect(fileStore.getCalls).toBe(0);
    expect(fileStore.getStreamCalls).toBe(0);
    expect(isLazyText(parsed.utf8)).toBe(true);
    expect(isLazyText(parsed.b64)).toBe(true);
    expect(await unspillLazyText(parsed.utf8, fileStore)).toBe(`${utf8Prefix}\uD800${utf8Suffix}`);
    expect(await unspillLazyText(parsed.b64, fileStore)).toBe(`data:image/png;base64,${base64Prefix}\uDC00${'z'.repeat(200)}`);

    const wire = textDecoder.decode(await readReplayableBody(jsonReplayableBody(parsed, fileStore)));
    expect(JSON.parse(wire)).toEqual({
      utf8: `${utf8Prefix}\uD800${utf8Suffix}`,
      b64: `data:image/png;base64,${base64Prefix}\uDC00${'z'.repeat(200)}`,
    });
  });

  test('spills only schema-allowed paths, distinguishes same-named keys by depth, preserves URL schemes inline, and ignores prototype keys', async () => {
    const fileStore = new SpyMemoryFileStore();
    let blobCount = 0;
    const big = 'a'.repeat(200);
    const json = JSON.stringify({
      toString: big,
      data: big,
      blocks: [
        { type: 'redacted', data: big },
        { type: 'image', source: { data: big } },
      ],
      link: `https://example.com/${'p'.repeat(200)}`,
    });

    const parsed = await parseInChunks(json, 31, {
      fileStore,
      allocateFileKey: encoding => `blobs/${blobCount++}.${encoding === 'base64-binary' ? 'bin' : 'txt'}`,
      thresholdBytes: 128,
      spillSchema: {
        fields: {
          blocks: { items: { fields: { source: { fields: { data: true } } } } },
          link: true,
        },
      },
    }) as {
      toString: unknown;
      data: unknown;
      blocks: [{ data: unknown }, { source: { data: unknown } }];
      link: unknown;
    };

    expect(typeof parsed.toString).toBe('string');
    expect(typeof parsed.data).toBe('string');
    expect(typeof parsed.blocks[0].data).toBe('string');
    expect(isLazyText(parsed.blocks[1].source.data)).toBe(true);
    expect(isLazyText(parsed.link)).toBe(true);
    expect((parsed.link as LazyText).chunks[0]).toEqual({ kind: 'inline', text: 'https://' });
    expect(textDecoder.decode(await readReplayableBody(jsonReplayableBody(parsed, fileStore)))).toBe(json);
  });

  test('rejects invalid UTF-8, invalid JSON syntax, and propagates FileStore putStream errors cleanly', async () => {
    const fileStore = new SpyMemoryFileStore();
    let blobCount = 0;

    await expect(parseInChunks(new Uint8Array([0xff, 0xfe]), 1, {
      fileStore,
      allocateFileKey: () => `blobs/${blobCount++}.bin`,
      spillSchema: { fields: { big: true } },
      thresholdBytes: 64,
    })).rejects.toBeInstanceOf(JsonStreamParseError);

    await expect(parseInChunks('{"a": 01}', 3, {
      fileStore,
      allocateFileKey: () => `blobs/${blobCount++}.bin`,
      spillSchema: { fields: { big: true } },
      thresholdBytes: 64,
    })).rejects.toBeInstanceOf(JsonStreamParseError);

    const failingStore: FileStore = {
      put: fileStore.put.bind(fileStore),
      putStream: async () => {
        throw new Error('R2 boom');
      },
      get: fileStore.get.bind(fileStore),
      getStream: fileStore.getStream.bind(fileStore),
      deleteKeys: fileStore.deleteKeys.bind(fileStore),
    };

    await expect(parseInChunks(JSON.stringify({ big: 'x'.repeat(200) }), 32, {
      fileStore: failingStore,
      allocateFileKey: () => `blobs/${blobCount++}.bin`,
      spillSchema: { fields: { big: true } },
      thresholdBytes: 64,
    })).rejects.toThrow('R2 boom');
  });

  test('decodes split escape sequences, surrogate pairs across chunk boundaries, leading BOM, and coalesced escaped UTF-8 blobs faithfully', async () => {
    const fileStore = new SpyMemoryFileStore();
    let blobCount = 0;

    // Craft raw JSON strings whose escape sequences and surrogate pairs fall on
    // every possible carry split (1-byte chunks exercise 1..11-char carry paths,
    // including `\uD83D` | `\uDE00`, `\uD83D\` | `uDE00`, `\uD83D\uDE0` | `0`,
    // `\"`, `\\"`, `\\\u0041`, and a literal leading U+FEFF).
    const escapedBody = 'Line "quoted" \\ backslash \t tab 中文😀\n'.repeat(30);
    const rawJson = `{"bom":"\uFEFF${'x'.repeat(20)}","tricky":"a\\"b\\\\c\\\\\\"d\\\\\\u0041e\\uD83D\\uDE00f\\uD83D\\\\g\\uD83D","spilled":${JSON.stringify(`\uFEFF${escapedBody}`)}}`;
    const expected = JSON.parse(rawJson) as Record<string, string>;

    for (const chunkSize of [1, 2, 5, 13, 64]) {
      const parsed = await parseInChunks(rawJson, chunkSize, {
        fileStore,
        allocateFileKey: encoding => `blobs/${blobCount++}.${encoding === 'base64-binary' ? 'bin' : 'txt'}`,
        spillSchema: { fields: { spilled: true } },
        thresholdBytes: 128,
      }) as { bom: string; tricky: string; spilled: LazyText };

      expect(parsed.bom).toBe(expected.bom);
      expect(parsed.tricky).toBe(expected.tricky);
      expect(isLazyText(parsed.spilled)).toBe(true);
      expect(await unspillLazyText(parsed.spilled, fileStore)).toBe(expected.spilled);

      const wire = textDecoder.decode(await readReplayableBody(jsonReplayableBody(parsed, fileStore)));
      expect(JSON.parse(wire)).toEqual(expected);
    }
  });
});

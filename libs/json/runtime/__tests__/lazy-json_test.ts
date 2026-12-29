import { describe, expect, test, vi } from 'vitest';

import { jsonReplayableBody } from '../src/index.ts';
import {
  HttpBodySourceError,
  readReplayableBody,
} from '@floway-dev/http';
import {
  createLazyText,
  encodeBase64,
  encodeHex,
  encodeJsonBody,
  parseJSONWithRawNumbers,
  unspillAllLazyText,
  type ExternalBlobRef,
  type LazyTextBlobRange,
  type LazyTextBlobStore,
} from '@floway-dev/json-shared';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const copy = new Uint8Array(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return encodeHex(new Uint8Array(digest));
};

const jsonEscapedByteLength = (text: string): number =>
  textEncoder.encode(JSON.stringify(text).slice(1, -1)).byteLength;

const makeUtf8Blob = async (fileKey: string, text: string): Promise<{ blob: ExternalBlobRef; bytes: Uint8Array }> => {
  const bytes = textEncoder.encode(text);
  return {
    bytes,
    blob: {
      fileKey,
      encoding: 'utf8',
      rawByteLength: bytes.byteLength,
      textByteLength: bytes.byteLength,
      jsonEscapedByteLength: jsonEscapedByteLength(text),
      sha256: await sha256Hex(bytes),
    },
  };
};

const makeBase64Blob = async (fileKey: string, raw: Uint8Array): Promise<{ blob: ExternalBlobRef; raw: Uint8Array; base64: string }> => {
  const base64 = encodeBase64(raw);
  return {
    raw,
    base64,
    blob: {
      fileKey,
      encoding: 'base64-binary',
      rawByteLength: raw.byteLength,
      textByteLength: base64.length,
      jsonEscapedByteLength: base64.length,
      sha256: await sha256Hex(raw),
    },
  };
};

const chunkedStream = (bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> => {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.byteLength, offset + chunkSize);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
};

const makeChunkedBlobStore = (
  entries: ReadonlyArray<readonly [string, Uint8Array]>,
  chunkSize = 7,
): {
  readonly store: LazyTextBlobStore;
  readonly getSpy: ReturnType<typeof vi.fn<(key: string, range?: LazyTextBlobRange) => Promise<Uint8Array | null>>>;
  readonly getStreamSpy: ReturnType<typeof vi.fn<(key: string, range?: LazyTextBlobRange) => Promise<ReadableStream<Uint8Array> | null>>>;
} => {
  const map = new Map(entries);
  const getSpy = vi.fn(async (key: string, range?: LazyTextBlobRange) => {
    const bytes = map.get(key);
    if (bytes === undefined) return null;
    return range === undefined ? bytes.slice() : bytes.slice(range.offset, range.offset + range.length);
  });
  const getStreamSpy = vi.fn(async (key: string, range?: LazyTextBlobRange) => {
    const bytes = map.get(key);
    if (bytes === undefined) return null;
    const slice = range === undefined ? bytes : bytes.subarray(range.offset, range.offset + range.length);
    return chunkedStream(slice, chunkSize);
  });
  return {
    store: { get: getSpy, getStream: getStreamSpy },
    getSpy,
    getStreamSpy,
  };
};

describe('plain JSON ReplayableBody', () => {
  test('serializes a value without lazy text and replays identically', async () => {
    const direct = jsonReplayableBody({ ok: true });
    expect(direct.contentLength).toBe(11);
    expect(await readReplayableBody(direct)).toEqual(textEncoder.encode('{"ok":true}'));
  });

  test('streams plain large inline JSON strings in bounded chunks without fileStore and matches exact contentLength', async () => {
    const largeAudio = 'A'.repeat(512 * 1024);
    const largeEscaped = `${'x'.repeat(32 * 1024 - 1)}😀\n"\\中文\ud800${'y'.repeat(128 * 1024)}`;
    const payload = {
      input: [
        { role: 'user', content: largeEscaped },
        { role: 'user', audio: largeAudio },
      ],
    };

    const body = jsonReplayableBody(payload);
    const expected = encodeJsonBody(payload);
    expect(body.contentLength).toBe(expected.byteLength);

    const chunks: Uint8Array[] = [];
    const reader = body.open().getReader();
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
    }
    expect(Math.max(...chunks.map(chunk => chunk.byteLength))).toBeLessThanOrEqual(256 * 1024);
    expect(chunks.length).toBeGreaterThan(15);
    expect(await readReplayableBody(body)).toEqual(expected);
  });
});

describe('streaming LazyText JSON ReplayableBody', () => {
  test('throws synchronously without fileStore and computes exact O(skeleton) contentLength with 0 FileStore calls before open/read', async () => {
    const utf8 = await makeUtf8Blob('k-sync-check', 'hello "world"\n中文😀');
    const lazy = createLazyText([
      { kind: 'inline', text: '<pre>' },
      { kind: 'blob', blob: utf8.blob },
      { kind: 'inline', text: '</pre>' },
    ]);
    const payload = { nested: [lazy], count: 3 };

    expect(() => jsonReplayableBody(payload)).toThrow('Cannot serialize LazyText JSON body without a fileStore');

    const { store, getSpy, getStreamSpy } = makeChunkedBlobStore([['k-sync-check', utf8.bytes]]);
    const body = jsonReplayableBody(payload, store);
    const unspilled = await unspillAllLazyText(payload, store);
    const expected = encodeJsonBody(unspilled);

    expect(body.contentLength).toBe(expected.byteLength);
    expect(getStreamSpy).toHaveBeenCalledTimes(0);

    // Opening the stream without reading must not eagerly start FileStore reads either.
    getSpy.mockClear();
    const unopened = body.open();
    expect(getStreamSpy).toHaveBeenCalledTimes(0);
    await unopened.cancel();
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(getStreamSpy).toHaveBeenCalledTimes(0);

    // Two independent replays stream via getStream with zero get() calls and emit identical bytes.
    const first = await readReplayableBody(body);
    const second = await readReplayableBody(body);
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(getStreamSpy).toHaveBeenCalledTimes(2);
  });

  test('matches unspilled jsonByteChunks byte-for-byte across utf8/base64 arbitrary chunk splits and JSON edge cases', async () => {
    const utf8Text = `\uFEFFQuote: " Slash: \\ Controls: \u0000\u0008\u0009\u000a\u000c\u000d\u001f CJK: 中文 Emoji: 😀👨‍👩‍👧‍👦 ${'abc\n"'.repeat(120)}`;
    const utf8Entry = await makeUtf8Blob('k-utf8-edge', utf8Text);

    const rawSizes = [0, 1, 2, 3, 4, 5, 55_001];
    const b64Entries = await Promise.all(rawSizes.map(async (size, idx) => {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + idx * 17 + 5) & 0xff;
      return await makeBase64Blob(`k-b64-${size}`, bytes);
    }));

    const sharedNode = { shared: true, ratio: parseJSONWithRawNumbers('1.0') };
    const sparseArray = new Array<unknown>(4);
    sparseArray[1] = 'present';
    sparseArray[3] = undefined;

    const largeInline = `${'x'.repeat(33_000)}😀\n"\\中文${'y'.repeat(33_000)}`;
    const lazyUtf8 = createLazyText([
      { kind: 'inline', text: 'prefix\t"' },
      { kind: 'blob', blob: utf8Entry.blob },
      { kind: 'inline', text: '"\nsuffix' },
    ]);
    const lazyB64List = b64Entries.map(entry => createLazyText([
      { kind: 'inline', text: 'data:application/octet-stream;base64,' },
      { kind: 'blob', blob: entry.blob },
    ]));

    const payload = {
      lazyUtf8,
      lazyB64List,
      largeInline,
      rawBigInt: parseJSONWithRawNumbers('9007199254740993'),
      rawFloat: parseJSONWithRawNumbers('1.00'),
      rawNegZero: parseJSONWithRawNumbers('-0'),
      jsNegZero: -0,
      nonFinite: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
      omittedInArray: [undefined, () => 'fn', Symbol('sym'), null, true, false],
      sparseArray,
      omittedProp: undefined,
      omittedFn: () => 1,
      omittedSym: Symbol('omit'),
      omittedViaToJson: { toJSON: () => undefined },
      dateVal: new Date('2026-06-01T12:34:56.789Z'),
      customToJson: { toJSON: () => ({ fromToJson: [1, 'ok'] }) },
      boxed: [new String('boxed-str'), new Number(42), new Boolean(false)],
      'key"with\ncontrols\u0000': 'escaped-key-value',
      dagA: sharedNode,
      dagB: sharedNode,
      nullProto: Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 }),
    };

    const storeEntries: Array<readonly [string, Uint8Array]> = [
      ['k-utf8-edge', utf8Entry.bytes],
      ...b64Entries.map((entry): readonly [string, Uint8Array] => [entry.blob.fileKey, entry.raw]),
    ];

    const expected = encodeJsonBody(await unspillAllLazyText(payload, makeChunkedBlobStore(storeEntries).store));

    // Verify 1-, 2-, 3-, 5-, and 7-byte stream splits (splitting multi-byte UTF-8 and Base64 triplets everywhere).
    for (const chunkSize of [1, 2, 3, 5, 7]) {
      const { store, getSpy, getStreamSpy } = makeChunkedBlobStore(storeEntries, chunkSize);
      const body = jsonReplayableBody(payload, store);

      expect(body.contentLength).toBe(expected.byteLength);
      const actual = await readReplayableBody(body);
      expect(actual).toEqual(expected);
      expect(getSpy).toHaveBeenCalledTimes(0);
      expect(getStreamSpy).toHaveBeenCalledTimes(storeEntries.length);
    }

    // Root LazyText (not wrapped in an object/array) matches unspilled JSON string.
    const { store: rootStore } = makeChunkedBlobStore(storeEntries, 2);
    const rootBody = jsonReplayableBody(lazyUtf8, rootStore);
    const rootExpected = encodeJsonBody(await unspillAllLazyText(lazyUtf8, rootStore));
    expect(rootBody.contentLength).toBe(rootExpected.byteLength);
    expect(await readReplayableBody(rootBody)).toEqual(rootExpected);

    // Circular structures and BigInt throw TypeError synchronously just like jsonByteChunks.
    const circular: Record<string, unknown> = { lazy: lazyUtf8 };
    circular.self = circular;
    expect(() => jsonReplayableBody(circular, rootStore)).toThrow(TypeError);
    expect(() => jsonReplayableBody({ lazy: lazyUtf8, big: 123n }, rootStore)).toThrow(TypeError);

    // Large single-chunk paths:
    // 1. > 55 KiB Base64 blob delivered as [1 byte, rest] (remLen > 0 with > 48 KiB block) and as one chunk (remLen === 0).
    // 2. > 32 KiB single-chunk unescaped UTF-8 blob with a 4-byte emoji surrogate pair straddling the 32 KiB slice boundary.
    const largeB64Entry = b64Entries.at(-1)!;
    const surrogateStraddleText = `${'a'.repeat(32 * 1024 - 1)}😀${'b'.repeat(2048)}`;
    const surrogateStraddleEntry = await makeUtf8Blob('k-utf8-straddle', surrogateStraddleText);
    const largePayload = {
      b64Rem: createLazyText([{ kind: 'blob', blob: largeB64Entry.blob }]),
      b64Whole: createLazyText([{ kind: 'blob', blob: { ...largeB64Entry.blob, fileKey: 'k-b64-whole' } }]),
      utf8Straddle: createLazyText([{ kind: 'blob', blob: surrogateStraddleEntry.blob }]),
    };
    const largeExpected = encodeJsonBody({
      b64Rem: largeB64Entry.base64,
      b64Whole: largeB64Entry.base64,
      utf8Straddle: surrogateStraddleText,
    });
    const largeChunkStore: LazyTextBlobStore = {
      get: async () => null,
      getStream: async (key: string) => {
        if (key === largeB64Entry.blob.fileKey) {
          const chunks = [largeB64Entry.raw.slice(0, 1), largeB64Entry.raw.slice(1)];
          let idx = 0;
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              if (idx >= chunks.length) {
                controller.close();
                return;
              }
              controller.enqueue(chunks[idx]!);
              idx += 1;
            },
          }, { highWaterMark: 0 });
        }
        if (key === 'k-b64-whole') return chunkedStream(largeB64Entry.raw, largeB64Entry.raw.byteLength);
        if (key === surrogateStraddleEntry.blob.fileKey) {
          return chunkedStream(surrogateStraddleEntry.bytes, surrogateStraddleEntry.bytes.byteLength);
        }
        return null;
      },
    };
    const largeBody = jsonReplayableBody(largePayload, largeChunkStore);
    expect(largeBody.contentLength).toBe(largeExpected.byteLength);
    expect(await readReplayableBody(largeBody)).toEqual(largeExpected);
  });

  test('bounds concurrent prefetched streams to PREFETCH_WINDOW and advances sliding window in document order', async () => {
    const blobCount = 10;
    const entries = await Promise.all(
      Array.from({ length: blobCount }, (_, i) => makeUtf8Blob(`win-${i}`, `payload-blob-${i}-${'z'.repeat(32)}`)),
    );
    const payload = {
      items: entries.map(entry => createLazyText([{ kind: 'blob', blob: entry.blob }])),
    };

    const openedKeys: string[] = [];
    let currentOpen = 0;
    let maxConcurrentOpen = 0;

    const bytesByKey = new Map(entries.map(e => [e.blob.fileKey, e.bytes]));
    const store: LazyTextBlobStore = {
      get: async () => { throw new Error('get() must not be called during streaming'); },
      getStream: async (key: string) => {
        openedKeys.push(key);
        currentOpen += 1;
        maxConcurrentOpen = Math.max(maxConcurrentOpen, currentOpen);
        const bytes = bytesByKey.get(key)!;
        let offset = 0;
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          currentOpen -= 1;
        };
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.byteLength) {
              release();
              controller.close();
              return;
            }
            const end = Math.min(bytes.byteLength, offset + 16);
            controller.enqueue(bytes.slice(offset, end));
            offset = end;
          },
          cancel() {
            release();
          },
        }, { highWaterMark: 0 });
      },
    };

    const body = jsonReplayableBody(payload, store);
    const reader = body.open().getReader();
    const chunks: Uint8Array[] = [];

    // First pull yields opening JSON framing and immediately prefetches exactly PREFETCH_WINDOW blobs.
    const first = await reader.read();
    expect(first.done).toBe(false);
    chunks.push(first.value!);
    expect(openedKeys).toEqual(['win-0', 'win-1', 'win-2', 'win-3']);
    expect(currentOpen).toBe(4);

    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
    }

    expect(openedKeys).toEqual(entries.map(e => e.blob.fileKey));
    expect(maxConcurrentOpen).toBe(4);
    expect(currentOpen).toBe(0);

    const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    expect(out.byteLength).toBe(body.contentLength);
    expect(JSON.parse(textDecoder.decode(out))).toEqual({
      items: entries.map((_, i) => `payload-blob-${i}-${'z'.repeat(32)}`),
    });
  });

  test('cancels active, prefetched, and late-resolving streams cleanly on cancel() and mid-stream errors without unhandled rejections', async () => {
    const entries = await Promise.all(
      Array.from({ length: 5 }, (_, i) => makeUtf8Blob(`cancel-${i}`, `block-${i}-${'a'.repeat(40)}`)),
    );
    const payload = {
      items: entries.map(entry => createLazyText([{ kind: 'blob', blob: entry.blob }])),
    };

    // 1. Cancel mid-stream: blob 0 active mid-read, blobs 1 & 2 resolved in prefetch queue, blob 3 resolves late.
    const cancelledKeys: string[] = [];
    let resolveLateBlob3!: (stream: ReadableStream<Uint8Array> | null) => void;
    const makeTrackedStream = (key: string, bytes: Uint8Array): ReadableStream<Uint8Array> => {
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.byteLength) {
            controller.close();
            return;
          }
          const end = Math.min(bytes.byteLength, offset + 10);
          controller.enqueue(bytes.slice(offset, end));
          offset = end;
        },
        cancel() {
          cancelledKeys.push(key);
        },
      }, { highWaterMark: 0 });
    };

    const cancelStore: LazyTextBlobStore = {
      get: async () => null,
      getStream: (key: string) => {
        if (key === 'cancel-3') {
          return new Promise<ReadableStream<Uint8Array> | null>(resolve => {
            resolveLateBlob3 = resolve;
          });
        }
        const entry = entries.find(e => e.blob.fileKey === key)!;
        return Promise.resolve(makeTrackedStream(key, entry.bytes));
      },
    };

    const body1 = jsonReplayableBody(payload, cancelStore);
    const reader1 = body1.open().getReader();
    // Read opening framing `{"items":["` then 1st chunk of blob 0 so blob 0 is locked mid-read.
    const c1 = await reader1.read();
    const c2 = await reader1.read();
    expect(c1.done).toBe(false);
    expect(c2.done).toBe(false);

    await reader1.cancel(new Error('client disconnected'));
    reader1.releaseLock();
    expect(cancelledKeys.sort()).toEqual(['cancel-0', 'cancel-1', 'cancel-2']);

    // Late resolution of blob 3 after cancel must also cancel immediately.
    resolveLateBlob3(makeTrackedStream('cancel-3', entries[3]!.bytes));
    await new Promise(resolve => { setTimeout(resolve, 0); });
    expect(cancelledKeys).toContain('cancel-3');

    // 2. Error on blob 0 while blob 1 is resolved, blob 2 rejected early, and blob 3 resolves late.
    const errCancelledKeys: string[] = [];
    let resolveErrLateBlob3!: (stream: ReadableStream<Uint8Array> | null) => void;
    const errorStore: LazyTextBlobStore = {
      get: async () => null,
      getStream: (key: string) => {
        if (key === 'cancel-0') return Promise.resolve(null);
        if (key === 'cancel-1') {
          return Promise.resolve(new ReadableStream<Uint8Array>({
            pull(controller) { controller.enqueue(entries[1]!.bytes); controller.close(); },
            cancel() { errCancelledKeys.push('cancel-1'); },
          }, { highWaterMark: 0 }));
        }
        if (key === 'cancel-2') return Promise.reject(new Error('early prefetched store rejection'));
        if (key === 'cancel-3') {
          return new Promise<ReadableStream<Uint8Array> | null>(resolve => {
            resolveErrLateBlob3 = resolve;
          });
        }
        return Promise.resolve(null);
      },
    };

    const body2 = jsonReplayableBody(payload, errorStore);
    const err = await readReplayableBody(body2).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpBodySourceError);
    expect(errCancelledKeys).toEqual(['cancel-1']);

    resolveErrLateBlob3(new ReadableStream<Uint8Array>({
      pull(controller) { controller.close(); },
      cancel() { errCancelledKeys.push('cancel-3'); },
    }, { highWaterMark: 0 }));
    await new Promise(resolve => { setTimeout(resolve, 0); });
    expect(errCancelledKeys).toEqual(['cancel-1', 'cancel-3']);
  });

  test('fails with HttpBodySourceError on missing, rejected, read-error, truncated, oversized, hash-mismatch, invalid-UTF8, and length-mismatch blobs', async () => {
    const utf8 = await makeUtf8Blob('u-ok', 'hello "world"\n');
    const b64 = await makeBase64Blob('b-ok', new Uint8Array([1, 2, 3, 4, 5]));
    const lazyUtf8 = createLazyText([{ kind: 'blob', blob: utf8.blob }]);
    const lazyB64 = createLazyText([{ kind: 'blob', blob: b64.blob }]);

    const expectBodySourceError = async (
      value: unknown,
      store: LazyTextBlobStore,
      expectedMessagePart: string,
      expectedCause?: unknown,
    ): Promise<void> => {
      const body = jsonReplayableBody(value, store);
      const caught = await readReplayableBody(body).catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(HttpBodySourceError);
      expect((caught as Error).message).toContain(expectedMessagePart);
      if (expectedCause !== undefined) {
        expect((caught as Error).cause).toBe(expectedCause);
      }
    };

    // 1. Missing blob (getStream returns null)
    await expectBodySourceError({ v: lazyUtf8 }, makeChunkedBlobStore([]).store, 'missing');

    // 2. Rejected getStream() preserves cause
    const openCause = new Error('R2 timeout');
    await expectBodySourceError(
      { v: lazyUtf8 },
      { get: async () => null, getStream: async () => { throw openCause; } },
      'Failed to open',
      openCause,
    );

    // 3. Stream read error mid-stream preserves cause
    const readCause = new Error('EIO disk read failure');
    await expectBodySourceError(
      { v: lazyUtf8 },
      {
        get: async () => null,
        getStream: async () => new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(utf8.bytes.slice(0, 4)); },
          pull() { throw readCause; },
        }),
      },
      'Failed reading',
      readCause,
    );

    // 4. Truncated stream (too few raw bytes)
    await expectBodySourceError(
      { v: lazyUtf8 },
      makeChunkedBlobStore([['u-ok', utf8.bytes.slice(0, 4)]], 2).store,
      'size mismatch',
    );

    // 5. Oversized stream (too many raw bytes)
    const oversized = new Uint8Array(utf8.bytes.byteLength + 2);
    oversized.set(utf8.bytes, 0);
    await expectBodySourceError(
      { v: lazyUtf8 },
      makeChunkedBlobStore([['u-ok', oversized]], 3).store,
      'size mismatch',
    );

    // 6. SHA-256 hash mismatch with identical byte length
    const tampered = utf8.bytes.slice();
    tampered[0] ^= 0x01;
    await expectBodySourceError(
      { v: lazyUtf8 },
      makeChunkedBlobStore([['u-ok', tampered]], 3).store,
      'hash mismatch',
    );

    // 7. Invalid UTF-8 bytes mid-stream
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0x80, 0xc0]);
    const invalidUtf8Lazy = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'u-bad-utf8',
        encoding: 'utf8',
        rawByteLength: invalidUtf8.byteLength,
        textByteLength: invalidUtf8.byteLength,
        jsonEscapedByteLength: invalidUtf8.byteLength,
        sha256: await sha256Hex(invalidUtf8),
      },
    }]);
    await expectBodySourceError(
      { v: invalidUtf8Lazy },
      makeChunkedBlobStore([['u-bad-utf8', invalidUtf8]], 2).store,
      'invalid UTF-8',
    );

    // 8. Truncated multi-byte UTF-8 sequence at EOF
    const truncatedMultibyte = new Uint8Array([0x61, 0xf0, 0x9f]);
    const truncatedMultibyteLazy = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'u-trunc-utf8',
        encoding: 'utf8',
        rawByteLength: truncatedMultibyte.byteLength,
        textByteLength: truncatedMultibyte.byteLength,
        jsonEscapedByteLength: truncatedMultibyte.byteLength,
        sha256: await sha256Hex(truncatedMultibyte),
      },
    }]);
    await expectBodySourceError(
      { v: truncatedMultibyteLazy },
      makeChunkedBlobStore([['u-trunc-utf8', truncatedMultibyte]], 1).store,
      'invalid UTF-8 at EOF',
    );

    // 9. utf8 jsonEscapedByteLength mismatch (declared too small & too large)
    const tooSmallUtf8Lazy = createLazyText([{
      kind: 'blob',
      blob: {
        ...utf8.blob,
        jsonEscapedByteLength: utf8.blob.jsonEscapedByteLength - 1,
      },
    }]);
    await expectBodySourceError(
      { v: tooSmallUtf8Lazy },
      makeChunkedBlobStore([['u-ok', utf8.bytes]], 3).store,
      'JSON-escaped length mismatch',
    );
    const tooLargeUtf8Lazy = createLazyText([{
      kind: 'blob',
      blob: {
        ...utf8.blob,
        jsonEscapedByteLength: utf8.blob.jsonEscapedByteLength + 1,
      },
    }]);
    await expectBodySourceError(
      { v: tooLargeUtf8Lazy },
      makeChunkedBlobStore([['u-ok', utf8.bytes]], 3).store,
      'JSON-escaped length mismatch',
    );

    // 10. base64-binary length mismatch (too small & too large)
    const tooSmallB64Lazy = createLazyText([{
      kind: 'blob',
      blob: {
        ...b64.blob,
        textByteLength: b64.blob.textByteLength - 1,
        jsonEscapedByteLength: b64.blob.jsonEscapedByteLength - 1,
      },
    }]);
    await expectBodySourceError(
      { v: tooSmallB64Lazy },
      makeChunkedBlobStore([['b-ok', b64.raw]], 2).store,
      'base64 length mismatch',
    );
    const tooLargeB64Lazy = createLazyText([{
      kind: 'blob',
      blob: {
        ...b64.blob,
        textByteLength: b64.blob.textByteLength + 1,
        jsonEscapedByteLength: b64.blob.jsonEscapedByteLength + 1,
      },
    }]);
    await expectBodySourceError(
      { v: tooLargeB64Lazy },
      makeChunkedBlobStore([['b-ok', b64.raw]], 2).store,
      'base64 length mismatch',
    );

    // 11. base64-binary SHA-256 mismatch
    const tamperedB64 = b64.raw.slice();
    tamperedB64[4] ^= 0xff;
    await expectBodySourceError(
      { v: lazyB64 },
      makeChunkedBlobStore([['b-ok', tamperedB64]], 2).store,
      'hash mismatch',
    );
  });

  test('coalesces contiguous pack slices into one ranged getStream and splits non-contiguous or reordered slices', async () => {
    const part0 = await makeBase64Blob('req.pack', new Uint8Array([1, 2, 3, 4, 5]));
    const part1 = await makeUtf8Blob('req.pack', 'middle "quoted"\nline');
    const part2 = await makeBase64Blob('req.pack', new Uint8Array([9, 8, 7, 6]));

    const pack = new Uint8Array(part0.raw.byteLength + part1.bytes.byteLength + part2.raw.byteLength);
    pack.set(part0.raw, 0);
    pack.set(part1.bytes, part0.raw.byteLength);
    pack.set(part2.raw, part0.raw.byteLength + part1.bytes.byteLength);

    const b0: ExternalBlobRef = { ...part0.blob, byteOffset: 0 };
    const b1: ExternalBlobRef = { ...part1.blob, byteOffset: part0.raw.byteLength };
    const b2: ExternalBlobRef = { ...part2.blob, byteOffset: part0.raw.byteLength + part1.bytes.byteLength };

    // Contiguous pack slices coalesce into one ranged getStream across chunk splits.
    const contiguousStore = makeChunkedBlobStore([['req.pack', pack]], 4);
    const contiguousBody = jsonReplayableBody({
      a: createLazyText([{ kind: 'blob', blob: b0 }]),
      b: createLazyText([{ kind: 'blob', blob: b1 }]),
      c: createLazyText([{ kind: 'blob', blob: b2 }]),
    }, contiguousStore.store);
    const contiguousWire = textDecoder.decode(await readReplayableBody(contiguousBody));
    expect(contiguousWire).toBe(JSON.stringify({
      a: part0.base64,
      b: 'middle "quoted"\nline',
      c: part2.base64,
    }));
    expect(contiguousStore.getStreamSpy).toHaveBeenCalledTimes(1);
    expect(contiguousStore.getStreamSpy).toHaveBeenCalledWith('req.pack', { offset: 0, length: pack.byteLength });

    // Dropping the middle slice creates a gap -> two ranged getStream calls.
    const gappedStore = makeChunkedBlobStore([['req.pack', pack]], 4);
    const gappedBody = jsonReplayableBody({
      a: createLazyText([{ kind: 'blob', blob: b0 }]),
      c: createLazyText([{ kind: 'blob', blob: b2 }]),
    }, gappedStore.store);
    expect(textDecoder.decode(await readReplayableBody(gappedBody))).toBe(JSON.stringify({
      a: part0.base64,
      c: part2.base64,
    }));
    expect(gappedStore.getStreamSpy).toHaveBeenCalledTimes(2);
    expect(gappedStore.getStreamSpy).toHaveBeenNthCalledWith(1, 'req.pack', { offset: 0, length: b0.rawByteLength });
    expect(gappedStore.getStreamSpy).toHaveBeenNthCalledWith(2, 'req.pack', { offset: b2.byteOffset!, length: b2.rawByteLength });

    // Tampering with the first slice inside a coalesced run fails with hash mismatch.
    const tamperedPack = pack.slice();
    tamperedPack[2] ^= 0x80;
    const tamperedStore = makeChunkedBlobStore([['req.pack', tamperedPack]], 4);
    const tamperedBody = jsonReplayableBody({
      a: createLazyText([{ kind: 'blob', blob: b0 }]),
      b: createLazyText([{ kind: 'blob', blob: b1 }]),
    }, tamperedStore.store);
    await expect(readReplayableBody(tamperedBody)).rejects.toThrow('hash mismatch');
  });
});

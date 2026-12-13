import { describe, expect, test, vi } from 'vitest';

import { encodeMultipartBody } from '../../src/http/multipart.ts';
import { sendHttp } from '../../src/http/send.ts';
import {
  findHttpBodySourceError,
  HttpBodySourceError,
  isFailoverTransportError,
  isReplayableBody,
  readReplayableBody,
} from '@floway-dev/http';
import {
  createLazyText,
  encodeBase64,
  encodeHex,
  type ExternalBlobRef,
  type HttpMultipartPart,
  type LazyText,
  type LazyTextBlobStore,
} from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const copy = new Uint8Array(bytes);
  return encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', copy)));
};

const makeBinaryBlob = async (fileKey: string, raw: Uint8Array): Promise<ExternalBlobRef> => {
  const b64Len = Math.ceil(raw.byteLength / 3) * 4;
  return {
    fileKey,
    encoding: 'base64-binary',
    rawByteLength: raw.byteLength,
    textByteLength: b64Len,
    jsonEscapedByteLength: b64Len,
    sha256: await sha256Hex(raw),
    jsonEscapedPolyHash: { hash: 1n, byteLength: b64Len },
  };
};

const makeUtf8Blob = async (fileKey: string, rawBytes: Uint8Array): Promise<ExternalBlobRef> => ({
  fileKey,
  encoding: 'utf8',
  rawByteLength: rawBytes.byteLength,
  textByteLength: rawBytes.byteLength,
  jsonEscapedByteLength: rawBytes.byteLength,
  sha256: await sha256Hex(rawBytes),
  jsonEscapedPolyHash: { hash: 2n, byteLength: rawBytes.byteLength },
});

const streamFromSizedChunks = (
  data: Uint8Array,
  chunkSizes: readonly number[],
  onCancel?: (reason: unknown) => void,
): ReadableStream<Uint8Array> => {
  let offset = 0;
  let sizeIndex = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.byteLength) {
        controller.close();
        return;
      }
      const step = chunkSizes[sizeIndex % chunkSizes.length]!;
      sizeIndex += 1;
      const end = Math.min(data.byteLength, offset + step);
      controller.enqueue(data.subarray(offset, end));
      offset = end;
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  }, { highWaterMark: 0 });
};

const makeChunkedStore = (
  entries: ReadonlyArray<readonly [string, Uint8Array]>,
  chunkSizes: readonly number[] = [7, 13, 3],
) => {
  const map = new Map(entries);
  const getSpy = vi.fn(async (key: string) => map.get(key)?.slice() ?? null);
  const cancelSpy = vi.fn();
  const getStreamSpy = vi.fn(async (key: string) => {
    const data = map.get(key);
    if (data === undefined) return null;
    return streamFromSizedChunks(data, chunkSizes, reason => cancelSpy(key, reason));
  });
  const store: LazyTextBlobStore = {
    get: getSpy,
    getStream: getStreamSpy,
  };
  return { store, getSpy, getStreamSpy, cancelSpy };
};

const normalizeBoundary = (bytes: Uint8Array, contentType: string): Uint8Array => {
  const match = /boundary=([^\s;]+)/.exec(contentType);
  if (match === null) throw new Error(`Missing boundary in content-type: ${contentType}`);
  const boundaryBytes = textEncoder.encode(match[1]!);
  const replacement = textEncoder.encode('BOUNDARY_NORMALIZED');
  const out: number[] = [];
  for (let i = 0; i < bytes.byteLength;) {
    let matched = i + boundaryBytes.byteLength <= bytes.byteLength;
    if (matched) {
      for (let j = 0; j < boundaryBytes.byteLength; j += 1) {
        if (bytes[i + j] !== boundaryBytes[j]) {
          matched = false;
          break;
        }
      }
    }
    if (matched) {
      for (const b of replacement) out.push(b);
      i += boundaryBytes.byteLength;
    } else {
      out.push(bytes[i]!);
      i += 1;
    }
  }
  return new Uint8Array(out);
};

const makeBinaryPayload = (length: number, seed: number): Uint8Array => {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 31 + seed) & 0xff;
  return out;
};

describe('encodeMultipartBody streaming lazy blobs', () => {
  test('streams base64-binary blobs directly byte-for-byte identical to buffered Uint8Array with O(1) contentLength and 2x replayability', async () => {
    const pngBytes = makeBinaryPayload(2051, 7);
    const maskBytes = makeBinaryPayload(513, 19);
    const pngBlob = await makeBinaryBlob('blobs/image.bin', pngBytes);
    const maskBlob = await makeBinaryBlob('blobs/mask.bin', maskBytes);
    const { store, getSpy, getStreamSpy } = makeChunkedStore([
      ['blobs/image.bin', pngBytes],
      ['blobs/mask.bin', maskBytes],
    ], [17, 64, 5]);

    const lazyParts: HttpMultipartPart[] = [
      { name: 'prompt', value: 'edit sky' },
      {
        name: 'image',
        value: {
          name: 'image_0.png',
          mediaType: 'image/png',
          lazyBase64: createLazyText([{ kind: 'blob', blob: pngBlob }]) as LazyText,
          byteLength: pngBytes.byteLength,
        },
      },
      {
        name: 'mask',
        value: {
          name: 'mask.png',
          mediaType: 'image/png',
          lazyBase64: createLazyText([{ kind: 'blob', blob: maskBlob }]) as LazyText,
          byteLength: maskBytes.byteLength,
        },
      },
      { name: 'model', value: 'gpt-image-2' },
    ];
    const eagerParts: HttpMultipartPart[] = [
      { name: 'prompt', value: 'edit sky' },
      { name: 'image', value: { name: 'image_0.png', mediaType: 'image/png', bytes: pngBytes } },
      { name: 'mask', value: { name: 'mask.png', mediaType: 'image/png', bytes: maskBytes } },
      { name: 'model', value: 'gpt-image-2' },
    ];

    const streamed = encodeMultipartBody(lazyParts, store);
    const buffered = encodeMultipartBody(eagerParts);

    // Exact O(1) contentLength computed with 0 FileStore reads before open().
    expect(streamed.body.contentLength).toBe(buffered.body.contentLength);
    expect(getStreamSpy).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(0);

    // Two sequential replays and two concurrent replays match buffered bytes identically.
    const expectedNormalized = normalizeBoundary(await readReplayableBody(buffered.body), buffered.contentType);
    const first = await readReplayableBody(streamed.body);
    const second = await readReplayableBody(streamed.body);
    const [concurrentA, concurrentB] = await Promise.all([
      readReplayableBody(streamed.body),
      readReplayableBody(streamed.body),
    ]);

    expect(first.byteLength).toBe(streamed.body.contentLength);
    expect(second).toEqual(first);
    expect(concurrentA).toEqual(first);
    expect(concurrentB).toEqual(first);
    expect(normalizeBoundary(first, streamed.contentType)).toEqual(expectedNormalized);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(getStreamSpy).toHaveBeenCalledTimes(8);
  });

  test('stream-decodes utf8 base64 blobs (including >64 KiB steps) and multi-chunk LazyText ropes across awkward chunk splits', async () => {
    for (const byteLen of [0, 1, 2, 3]) {
      const raw = makeBinaryPayload(byteLen, byteLen + 3);
      const b64 = encodeBase64(raw);
      const utf8Bytes = textEncoder.encode(b64);
      const utf8Blob = await makeUtf8Blob(`utf8-${byteLen}`, utf8Bytes);

      const { store, getSpy, getStreamSpy } = makeChunkedStore([
        [`utf8-${byteLen}`, utf8Bytes],
      ], [1, 2, 1, 3, 5]);

      const lazyParts: HttpMultipartPart[] = [
        { name: 'prompt', value: `len-${byteLen}` },
        {
          name: 'image',
          value: {
            name: `img-${byteLen}.png`,
            mediaType: 'image/png',
            lazyBase64: createLazyText([{ kind: 'blob', blob: utf8Blob }]) as LazyText,
            byteLength: raw.byteLength,
          },
        },
      ];
      const eagerParts: HttpMultipartPart[] = [
        { name: 'prompt', value: `len-${byteLen}` },
        { name: 'image', value: { name: `img-${byteLen}.png`, mediaType: 'image/png', bytes: raw } },
      ];

      const streamed = encodeMultipartBody(lazyParts, store);
      const buffered = encodeMultipartBody(eagerParts);
      expect(streamed.body.contentLength).toBe(buffered.body.contentLength);
      expect(getStreamSpy).toHaveBeenCalledTimes(0);

      const actual = await readReplayableBody(streamed.body);
      const replay = await readReplayableBody(streamed.body);
      expect(actual.byteLength).toBe(streamed.body.contentLength);
      expect(replay).toEqual(actual);
      expect(normalizeBoundary(actual, streamed.contentType)).toEqual(
        normalizeBoundary(await readReplayableBody(buffered.body), buffered.contentType),
      );
      expect(getSpy).toHaveBeenCalledTimes(0);
    }

    // Large (>64 KiB) single-chunk utf8 Base64 payload exercises multi-step BASE64_DECODE_STEP_CHARS slicing.
    const largeRaw = makeBinaryPayload(60_000, 11);
    const largeUtf8Bytes = textEncoder.encode(encodeBase64(largeRaw));
    const largeUtf8Blob = await makeUtf8Blob('utf8-60k', largeUtf8Bytes);
    const largeStore = makeChunkedStore([['utf8-60k', largeUtf8Bytes]], [largeUtf8Bytes.byteLength]).store;
    const streamedLarge = encodeMultipartBody([
      { name: 'image', value: { name: 'large.png', mediaType: 'image/png', lazyBase64: createLazyText([{ kind: 'blob', blob: largeUtf8Blob }]) as LazyText, byteLength: largeRaw.byteLength } },
    ], largeStore);
    const bufferedLarge = encodeMultipartBody([
      { name: 'image', value: { name: 'large.png', mediaType: 'image/png', bytes: largeRaw } },
    ]);
    expect(streamedLarge.body.contentLength).toBe(bufferedLarge.body.contentLength);
    expect(normalizeBoundary(await readReplayableBody(streamedLarge.body), streamedLarge.contentType)).toEqual(
      normalizeBoundary(await readReplayableBody(bufferedLarge.body), bufferedLarge.contentType),
    );

    // Multi-chunk LazyText with genuinely off-4-char inline/utf8 boundaries AND a non-3-multiple
    // base64-binary blob delivered in [2, 2, 1] byte chunks to exercise binaryCarry both mid-stream and at EOF.
    const part1Raw = makeBinaryPayload(6, 1);
    const part2Raw = makeBinaryPayload(6, 2);
    const tailBinaryRaw = makeBinaryPayload(5, 3); // 5 % 3 === 2 -> emits trailing '=' on EOF flush
    const fullRaw = new Uint8Array([...part1Raw, ...part2Raw, ...tailBinaryRaw]);
    const part1B64 = encodeBase64(part1Raw); // 8 chars
    const part2B64 = encodeBase64(part2Raw); // 8 chars
    const utf8BridgeBytes = textEncoder.encode(part1B64.slice(5) + part2B64.slice(0, 2)); // 5 chars (off 4-char boundary)
    const utf8BridgeBlob = await makeUtf8Blob('multi-utf8', utf8BridgeBytes);
    const tailBinaryBlob = await makeBinaryBlob('multi-bin', tailBinaryRaw);

    const multiLazy = createLazyText([
      { kind: 'inline', text: part1B64.slice(0, 5) }, // 5 chars -> leaves 1-char carry
      { kind: 'blob', blob: utf8BridgeBlob }, // 5 chars -> leaves 2-char carry
      { kind: 'inline', text: part2B64.slice(2) }, // 6 chars -> aligns at 16 chars
      { kind: 'blob', blob: tailBinaryBlob }, // 5 raw bytes -> 8 Base64 chars ending in '='
    ]) as LazyText;

    const { store } = makeChunkedStore([
      ['multi-utf8', utf8BridgeBytes],
      ['multi-bin', tailBinaryRaw],
    ], [2, 2, 1]);

    const streamed = encodeMultipartBody([
      { name: 'image', value: { name: 'multi.png', mediaType: 'image/png', lazyBase64: multiLazy, byteLength: fullRaw.byteLength } },
    ], store);
    const buffered = encodeMultipartBody([
      { name: 'image', value: { name: 'multi.png', mediaType: 'image/png', bytes: fullRaw } },
    ]);

    expect(streamed.body.contentLength).toBe(buffered.body.contentLength);
    expect(normalizeBoundary(await readReplayableBody(streamed.body), streamed.contentType)).toEqual(
      normalizeBoundary(await readReplayableBody(buffered.body), buffered.contentType),
    );
  });

  test('cancels and releases active blob stream readers cleanly between pulls, mid-read, and while getStream is pending', async () => {
    const raw = makeBinaryPayload(128, 5);
    const blob = await makeBinaryBlob('cancel-between', raw);
    const lazy = createLazyText([{ kind: 'blob', blob }]) as LazyText;

    // 1. Cancel between pulls after reading opening header + first blob chunk.
    const betweenStore = makeChunkedStore([['cancel-between', raw]], [8]);
    const encoded1 = encodeMultipartBody([
      { name: 'file', value: { name: 'a.bin', mediaType: 'application/octet-stream', lazyBase64: lazy, byteLength: raw.byteLength } },
    ], betweenStore.store);
    const reader1 = encoded1.body.open().getReader();
    await reader1.read(); // opening boundary
    await reader1.read(); // part header
    await reader1.read(); // first 8-byte blob chunk
    await reader1.cancel('client-stop');
    reader1.releaseLock();
    expect(betweenStore.cancelSpy).toHaveBeenCalledTimes(1);
    expect(betweenStore.cancelSpy).toHaveBeenCalledWith('cancel-between', 'client-stop');

    // 2. Cancel while underlying reader.read() is suspended (must NOT deadlock or throw size mismatch).
    let innerCancelled = false;
    let unblockPull: (() => void) | null = null;
    const blockingStore: LazyTextBlobStore = {
      get: async () => raw,
      getStream: async () => new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(resolve => {
            unblockPull = resolve;
          });
        },
        cancel() {
          innerCancelled = true;
          unblockPull?.();
        },
      }, { highWaterMark: 0 }),
    };
    const encoded2 = encodeMultipartBody([
      { name: 'file', value: { name: 'b.bin', mediaType: 'application/octet-stream', lazyBase64: lazy, byteLength: raw.byteLength } },
    ], blockingStore);
    const reader2 = encoded2.body.open().getReader();
    await reader2.read(); // boundary
    await reader2.read(); // header
    const pendingRead = reader2.read(); // blocks inside blob reader.read()
    await Promise.resolve();
    await Promise.resolve();
    await reader2.cancel('abort-mid-read');
    const pendingStep = await pendingRead;
    expect(pendingStep.done).toBe(true);
    expect(innerCancelled).toBe(true);
    reader2.releaseLock();

    // 3. Cancel while fileStore.getStream() promise is still pending forwards exact reason on resolution.
    let resolveGetStream!: (stream: ReadableStream<Uint8Array> | null) => void;
    let lateCancelReason: unknown;
    const lateStore: LazyTextBlobStore = {
      get: async () => raw,
      getStream: () => new Promise<ReadableStream<Uint8Array> | null>(resolve => {
        resolveGetStream = resolve;
      }),
    };
    const encoded3 = encodeMultipartBody([
      { name: 'file', value: { name: 'c.bin', mediaType: 'application/octet-stream', lazyBase64: lazy, byteLength: raw.byteLength } },
    ], lateStore);
    const reader3 = encoded3.body.open().getReader();
    await reader3.read(); // boundary
    await reader3.read(); // header
    const pendingRead3 = reader3.read();
    await Promise.resolve();
    const cancelPromise = reader3.cancel('abort-during-open');
    resolveGetStream(new ReadableStream<Uint8Array>({
      pull() {},
      cancel(reason) {
        lateCancelReason = reason;
      },
    }, { highWaterMark: 0 }));
    await cancelPromise;
    await pendingRead3;
    expect(lateCancelReason).toBe('abort-during-open');
    reader3.releaseLock();
  });

  test('fails upfront on missing fileStore or mismatched binary byteLength and throws HttpBodySourceError on missing, corrupted, BOM, or invalid blobs', async () => {
    const raw = makeBinaryPayload(21, 9);
    const binaryBlob = await makeBinaryBlob('err-bin', raw);
    const lazyBinary = createLazyText([{ kind: 'blob', blob: binaryBlob }]) as LazyText;

    // Upfront error when fileStore is absent.
    expect(() => encodeMultipartBody([
      { name: 'file', value: { name: 'a.bin', mediaType: 'application/octet-stream', lazyBase64: lazyBinary, byteLength: raw.byteLength } },
    ])).toThrow('Cannot serialize lazy multipart file part without a fileStore');

    // Upfront error when direct base64-binary byteLength disagrees with rawByteLength.
    const okStore = makeChunkedStore([['err-bin', raw]]).store;
    expect(() => encodeMultipartBody([
      { name: 'file', value: { name: 'a.bin', mediaType: 'application/octet-stream', lazyBase64: lazyBinary, byteLength: raw.byteLength + 1 } },
    ], okStore)).toThrow('byteLength mismatch');

    const expectBodySourceFailure = async (
      parts: readonly HttpMultipartPart[],
      store: LazyTextBlobStore,
      pattern: string | RegExp,
    ): Promise<void> => {
      const encoded = encodeMultipartBody(parts, store);
      let caught: unknown;
      try {
        await readReplayableBody(encoded.body);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HttpBodySourceError);
      expect(findHttpBodySourceError(caught)).not.toBeNull();
      expect(isFailoverTransportError(caught)).toBe(false);
      expect((caught as Error).message).toMatch(pattern);
    };

    const binPart: HttpMultipartPart[] = [
      { name: 'file', value: { name: 'a.bin', mediaType: 'application/octet-stream', lazyBase64: lazyBinary, byteLength: raw.byteLength } },
    ];

    // Missing blob, getStream failure, truncated blob, oversized blob, hash mismatch (base64-binary).
    await expectBodySourceFailure(binPart, makeChunkedStore([]).store, /missing/);
    await expectBodySourceFailure(binPart, {
      get: async () => null,
      getStream: async () => { throw new Error('disk io error'); },
    }, /Failed to open external lazy-text blob stream/);
    await expectBodySourceFailure(binPart, makeChunkedStore([['err-bin', raw.subarray(0, 10)]]).store, /size mismatch/);
    await expectBodySourceFailure(binPart, makeChunkedStore([['err-bin', new Uint8Array([...raw, 0])]]).store, /size mismatch/);
    const flipped = new Uint8Array(raw);
    flipped[0] ^= 0xff;
    await expectBodySourceFailure(binPart, makeChunkedStore([['err-bin', flipped]]).store, /hash mismatch/);

    // UTF-8 base64 blob failures: wrong declared byteLength (too small & too large), invalid UTF-8, BOM, invalid canonical Base64.
    const validUtf8B64 = textEncoder.encode(encodeBase64(raw));
    const utf8Blob = await makeUtf8Blob('err-utf8', validUtf8B64);
    const lazyUtf8 = createLazyText([{ kind: 'blob', blob: utf8Blob }]) as LazyText;
    const utf8Store = makeChunkedStore([['err-utf8', validUtf8B64]], [3]).store;

    await expectBodySourceFailure([
      { name: 'file', value: { name: 'u.bin', mediaType: 'application/octet-stream', lazyBase64: lazyUtf8, byteLength: raw.byteLength - 1 } },
    ], utf8Store, /decoded byteLength mismatch/);
    await expectBodySourceFailure([
      { name: 'file', value: { name: 'u.bin', mediaType: 'application/octet-stream', lazyBase64: lazyUtf8, byteLength: raw.byteLength + 1 } },
    ], utf8Store, /decoded byteLength mismatch/);

    // Invalid UTF-8 bytes in utf8 blob (including truncated trailing multi-byte sequence).
    const invalidUtf8 = new Uint8Array([0x41, 0x41, 0x41, 0x41, 0xe2, 0x82]);
    const invalidUtf8Blob = await makeUtf8Blob('bad-utf8', invalidUtf8);
    await expectBodySourceFailure([
      { name: 'file', value: { name: 'u.bin', mediaType: 'application/octet-stream', lazyBase64: createLazyText([{ kind: 'blob', blob: invalidUtf8Blob }]) as LazyText, byteLength: 4 } },
    ], makeChunkedStore([['bad-utf8', invalidUtf8]], [2]).store, /invalid UTF-8/);

    // Leading UTF-8 BOM (EF BB BF) must be preserved (ignoreBOM: true) and rejected as invalid canonical Base64.
    const bomPrefixed = new Uint8Array([0xef, 0xbb, 0xbf, 0x41, 0x41, 0x41, 0x41]);
    const bomBlob = await makeUtf8Blob('bom-b64', bomPrefixed);
    await expectBodySourceFailure([
      { name: 'file', value: { name: 'u.bin', mediaType: 'application/octet-stream', lazyBase64: createLazyText([{ kind: 'blob', blob: bomBlob }]) as LazyText, byteLength: 3 } },
    ], makeChunkedStore([['bom-b64', bomPrefixed]], [3, 4]).store, /Invalid canonical base64/);

    // Invalid canonical Base64 cases: bad symbol, ASCII whitespace, interior '=', non-zero trailing bits, truncated group.
    for (const badB64 of ['!@#$', 'AA A', 'AA==BBBB', 'AB==', 'ABC']) {
      const badBytes = textEncoder.encode(badB64);
      const badBlob = await makeUtf8Blob('bad-b64', badBytes);
      await expectBodySourceFailure([
        { name: 'file', value: { name: 'u.bin', mediaType: 'application/octet-stream', lazyBase64: createLazyText([{ kind: 'blob', blob: badBlob }]) as LazyText, byteLength: 3 } },
      ], makeChunkedStore([['bad-b64', badBytes]], [1, 2]).store, /Invalid canonical base64/);
    }
  });

  test('sendHttp threads fileStore into multipart serialization and panics without failover on missing store or corrupt blob', async () => {
    const pngBytes = makeBinaryPayload(64, 42);
    const pngBlob = await makeBinaryBlob('send-mp-1', pngBytes);
    const lazyFile = {
      name: 'photo.png',
      mediaType: 'image/png',
      lazyBase64: createLazyText([{ kind: 'blob', blob: pngBlob }]) as LazyText,
      byteLength: pngBytes.byteLength,
    };

    // Missing fileStore panics upfront.
    await expect(sendHttp({
      upstreamId: 'up-mp',
      url: 'https://api.example.test/v1/images/edits',
      method: 'POST',
      headers: [],
      body: { kind: 'multipart', parts: [{ name: 'image', value: lazyFile }] },
    }, {
      fetcher: async () => new Response('ok'),
      signal: new AbortController().signal,
    })).rejects.toThrow('Cannot serialize lazy multipart file part without a fileStore');

    // Valid fileStore streams via getStream (0 get calls) and delivers exact FormData bytes.
    const { store, getSpy, getStreamSpy } = makeChunkedStore([['send-mp-1', pngBytes]], [16]);
    let uploadedBytes: Uint8Array | undefined;
    let uploadedContentLength: number | undefined;
    const okRes = await sendHttp({
      upstreamId: 'up-mp',
      url: 'https://api.example.test/v1/images/edits',
      method: 'POST',
      headers: [],
      body: {
        kind: 'multipart',
        parts: [
          { name: 'prompt', value: 'stream me' },
          { name: 'image', value: lazyFile },
        ],
      },
    }, {
      fetcher: async (_url, init) => {
        expect(isReplayableBody(init.body)).toBe(true);
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        uploadedContentLength = init.body.contentLength;
        const bodyBytes = await readReplayableBody(init.body);
        expect(bodyBytes.byteLength).toBe(uploadedContentLength);
        const contentType = new Headers(init.headers).get('content-type')!;
        const form = await new Response(bodyBytes, { headers: { 'content-type': contentType } }).formData();
        const file = form.get('image') as File;
        uploadedBytes = new Uint8Array(await file.arrayBuffer());
        return new Response('ok', { status: 200 });
      },
      signal: new AbortController().signal,
      fileStore: store,
    });
    expect(okRes.ok).toBe(true);
    expect(uploadedBytes).toEqual(pngBytes);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(getStreamSpy).toHaveBeenCalledTimes(1);

    // Corrupted blob panics with HttpBodySourceError without converting to HttpTransportFailure.
    const corruptBytes = new Uint8Array(pngBytes);
    corruptBytes[5] ^= 0x01;
    const corruptStore = makeChunkedStore([['send-mp-1', corruptBytes]], [16]).store;
    let sendCaught: unknown;
    try {
      await sendHttp({
        upstreamId: 'up-mp',
        url: 'https://api.example.test/v1/images/edits',
        method: 'POST',
        headers: [],
        body: { kind: 'multipart', parts: [{ name: 'image', value: lazyFile }] },
      }, {
        fetcher: async (_url, init) => {
          if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
          await readReplayableBody(init.body);
          return new Response('ok');
        },
        signal: new AbortController().signal,
        fileStore: corruptStore,
      });
    } catch (error) {
      sendCaught = error;
    }
    expect(sendCaught).toBeInstanceOf(HttpBodySourceError);
    expect(findHttpBodySourceError(sendCaught)).not.toBeNull();
    expect((sendCaught as Error).message).toMatch(/hash mismatch/);
  });
});

import { expect, test } from 'vitest';

import {
  R2FileStore,
  type R2BucketLike,
  type R2GetOptionsLike,
  type R2MultipartUploadLike,
  type R2ObjectBodyLike,
  type R2UploadedPartLike,
} from '../src/r2-file-store.ts';
import { assertEquals } from '@floway-dev/test-utils';

const MIB = 1024 * 1024;
const R2_MIN_PART_SIZE = 5 * MIB;

const streamFromChunks = (chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> => {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]!);
      index += 1;
    },
  });
};

const readStream = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(stream).arrayBuffer());

const toUint8Array = async (
  value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
): Promise<Uint8Array> => {
  if (value === null) return new Uint8Array(0);
  if (value instanceof Uint8Array) return value.slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value).slice();
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  return await readStream(value as ReadableStream<Uint8Array>);
};

interface RecordedMultipart {
  readonly key: string;
  readonly partSizes: number[];
  readonly partNumbers: number[];
  aborted: boolean;
  completed: boolean;
}

class FakeR2Bucket implements R2BucketLike {
  store = new Map<string, Uint8Array>();
  putCalls: Array<{ readonly key: string; readonly wasStream: boolean }> = [];
  deleteCalls: string[][] = [];
  multiparts: RecordedMultipart[] = [];
  failUploadPartAt: { readonly partNumber: number; readonly error: Error } | null = null;

  async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null): Promise<unknown> {
    this.putCalls.push({ key, wasStream: value instanceof ReadableStream });
    this.store.set(key, await toUint8Array(value));
    return {};
  }

  head(key: string): Promise<unknown> {
    return Promise.resolve(this.store.has(key) ? { key } : null);
  }

  getCalls: Array<{ readonly key: string; readonly options: R2GetOptionsLike | undefined }> = [];

  get(key: string, options?: R2GetOptionsLike): Promise<R2ObjectBodyLike | null> {
    this.getCalls.push({ key, options });
    const body = this.store.get(key);
    if (!body) return Promise.resolve(null);
    const range = options?.range;
    const snapshot = range === undefined
      ? body.slice()
      : body.slice(range.offset, range.offset + range.length);
    return Promise.resolve({
      body: streamFromChunks(snapshot.byteLength > 0 ? [snapshot] : []),
      arrayBuffer: () => Promise.resolve(snapshot.buffer),
    });
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    this.deleteCalls.push([...list]);
    for (const key of list) this.store.delete(key);
  }

  async createMultipartUpload(key: string): Promise<R2MultipartUploadLike> {
    const record: RecordedMultipart = {
      key,
      partSizes: [],
      partNumbers: [],
      aborted: false,
      completed: false,
    };
    this.multiparts.push(record);
    const parts = new Map<number, Uint8Array>();

    return {
      uploadPart: async (partNumber, value): Promise<R2UploadedPartLike> => {
        if (this.failUploadPartAt?.partNumber === partNumber) {
          throw this.failUploadPartAt.error;
        }
        const bytes = await toUint8Array(value);
        record.partNumbers.push(partNumber);
        record.partSizes.push(bytes.byteLength);
        parts.set(partNumber, bytes);
        return { partNumber, etag: `etag-${partNumber}` };
      },
      complete: async (uploadedParts): Promise<unknown> => {
        // Mirror R2's uniform >= 5 MiB non-final part size rule.
        const nonFinal = uploadedParts.slice(0, -1).map(part => parts.get(part.partNumber)!.byteLength);
        for (const size of nonFinal) {
          if (size < R2_MIN_PART_SIZE) throw new Error(`R2 part too small: ${size}`);
          if (size !== nonFinal[0]) throw new Error(`R2 non-uniform part sizes: ${nonFinal.join(',')}`);
        }
        const ordered = uploadedParts.map(part => parts.get(part.partNumber)!);
        const total = ordered.reduce((sum, part) => sum + part.byteLength, 0);
        const combined = new Uint8Array(total);
        let offset = 0;
        for (const part of ordered) {
          combined.set(part, offset);
          offset += part.byteLength;
        }
        record.completed = true;
        this.store.set(key, combined);
        return {};
      },
      abort: async (): Promise<void> => {
        record.aborted = true;
      },
    };
  }
}

test('R2FileStore deletes exact keys in one R2 batch', async () => {
  const bucket = new FakeR2Bucket();
  await bucket.put('drop/a', new Uint8Array([1]));
  await bucket.put('drop/ab', new Uint8Array([2]));

  await new R2FileStore(bucket).deleteKeys(['drop/a', 'missing']);

  assertEquals([...bucket.store.keys()], ['drop/ab']);
  assertEquals(bucket.deleteCalls, [['drop/a', 'missing']]);
});

test('R2FileStore putStream uses a single put up to 5 MiB and getStream returns object body or null', async () => {
  const bucket = new FakeR2Bucket();
  const store = new R2FileStore(bucket);

  assertEquals(await store.getStream('small/missing.bin'), null);

  await store.putStream('small/empty.bin', streamFromChunks([]));
  assertEquals(await store.get('small/empty.bin'), new Uint8Array(0));

  const exactFiveMib = new Uint8Array(R2_MIN_PART_SIZE);
  exactFiveMib[0] = 0x11;
  exactFiveMib[exactFiveMib.byteLength - 1] = 0x99;
  await store.putStream('small/five-mib.bin', streamFromChunks([
    exactFiveMib.subarray(0, 2 * MIB),
    exactFiveMib.subarray(2 * MIB),
  ]));

  expect(bucket.multiparts).toHaveLength(0);
  expect(bucket.putCalls).toEqual([
    { key: 'small/empty.bin', wasStream: false },
    { key: 'small/five-mib.bin', wasStream: false },
  ]);
  const stream = await store.getStream('small/five-mib.bin');
  expect(stream).not.toBeNull();
  const stored = await readStream(stream!);
  expect(stored.byteLength).toBe(R2_MIN_PART_SIZE);
  expect(stored[0]).toBe(0x11);
  expect(stored[R2_MIN_PART_SIZE - 1]).toBe(0x99);
});

test('R2FileStore putStream splits unknown-length streams over 5 MiB into uniform 5 MiB multipart parts', async () => {
  const bucket = new FakeR2Bucket();
  const store = new R2FileStore(bucket);

  // 11 MiB delivered in irregular chunks crossing 5 MiB boundaries.
  const total = 11 * MIB;
  const payload = new Uint8Array(total);
  for (let i = 0; i < total; i += 4096) payload[i] = (i / 4096) & 0xff;
  payload[total - 1] = 0xfe;

  await store.putStream('multi/11mib.bin', streamFromChunks([
    payload.subarray(0, 3 * MIB),
    payload.subarray(3 * MIB, 7 * MIB),
    new Uint8Array(0),
    payload.subarray(7 * MIB, 10 * MIB),
    payload.subarray(10 * MIB),
  ]));

  expect(bucket.multiparts).toHaveLength(1);
  expect(bucket.multiparts[0]).toEqual({
    key: 'multi/11mib.bin',
    partNumbers: [1, 2, 3],
    partSizes: [R2_MIN_PART_SIZE, R2_MIN_PART_SIZE, 1 * MIB],
    aborted: false,
    completed: true,
  });
  const roundTrip = await readStream((await store.getStream('multi/11mib.bin'))!);
  expect(roundTrip.byteLength).toBe(total);
  expect(roundTrip[0]).toBe(payload[0]);
  expect(roundTrip[5 * MIB]).toBe(payload[5 * MIB]);
  expect(roundTrip[total - 1]).toBe(0xfe);

  // Exact 10 MiB produces exactly two 5 MiB parts (no trailing 0-byte part).
  const tenMib = payload.subarray(0, 10 * MIB);
  await store.putStream('multi/10mib.bin', streamFromChunks([
    tenMib.subarray(0, 4 * MIB),
    tenMib.subarray(4 * MIB, 8 * MIB),
    tenMib.subarray(8 * MIB),
  ]));
  expect(bucket.multiparts[1]).toEqual({
    key: 'multi/10mib.bin',
    partNumbers: [1, 2],
    partSizes: [R2_MIN_PART_SIZE, R2_MIN_PART_SIZE],
    aborted: false,
    completed: true,
  });
});

test('R2FileStore putStream aborts multipart upload and rethrows on source or uploadPart failure', async () => {
  const bucket = new FakeR2Bucket();
  const store = new R2FileStore(bucket);

  const sourceErr = new Error('gzip stream failed');
  let step = 0;
  const failingStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      step += 1;
      if (step === 1) {
        controller.enqueue(new Uint8Array(R2_MIN_PART_SIZE + 1024));
        return;
      }
      controller.error(sourceErr);
    },
  });

  await expect(store.putStream('multi/source-fail.bin', failingStream)).rejects.toBe(sourceErr);
  expect(bucket.multiparts[0]?.aborted).toBe(true);
  expect(bucket.multiparts[0]?.completed).toBe(false);
  assertEquals(await store.get('multi/source-fail.bin'), null);

  const partErr = new Error('R2 uploadPart 503');
  bucket.failUploadPartAt = { partNumber: 2, error: partErr };
  await expect(
    store.putStream('multi/part-fail.bin', streamFromChunks([new Uint8Array(R2_MIN_PART_SIZE + 16)])),
  ).rejects.toBe(partErr);
  expect(bucket.multiparts[1]?.aborted).toBe(true);
  expect(bucket.multiparts[1]?.completed).toBe(false);
});

test('R2FileStore get and getStream forward byte ranges and handle zero-length and invalid ranges', async () => {
  const bucket = new FakeR2Bucket();
  const store = new R2FileStore(bucket);
  const payload = new Uint8Array(100);
  for (let i = 0; i < payload.byteLength; i += 1) payload[i] = i;
  await store.put('pack/req.pack', payload);

  const expected = payload.slice(12, 47);
  assertEquals(await store.get('pack/req.pack', { offset: 12, length: 35 }), expected);
  assertEquals(
    await readStream((await store.getStream('pack/req.pack', { offset: 12, length: 35 }))!),
    expected,
  );
  expect(bucket.getCalls.slice(-2)).toEqual([
    { key: 'pack/req.pack', options: { range: { offset: 12, length: 35 } } },
    { key: 'pack/req.pack', options: { range: { offset: 12, length: 35 } } },
  ]);

  await store.put('pack/empty.pack', new Uint8Array(0));
  assertEquals(await store.get('pack/req.pack', { offset: 20, length: 0 }), new Uint8Array(0));
  assertEquals(
    await readStream((await store.getStream('pack/empty.pack', { offset: 0, length: 0 }))!),
    new Uint8Array(0),
  );
  assertEquals(await store.get('pack/missing.pack', { offset: 0, length: 10 }), null);
  assertEquals(await store.getStream('pack/missing.pack', { offset: 0, length: 0 }), null);
  await expect(store.get('pack/req.pack', { offset: -1, length: 5 })).rejects.toThrow(RangeError);
});

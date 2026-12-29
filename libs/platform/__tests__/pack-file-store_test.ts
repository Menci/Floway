import { describe, expect, test, vi } from 'vitest';

import {
  PackFileStore,
  validateFileStoreByteRange,
  type FileStore,
  type FileStoreByteRange,
} from '../src/index.ts';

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
  }, { highWaterMark: 0 });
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

const readAll = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const makeSpyFileStore = (chunkSize = 13) => {
  const files = new Map<string, Uint8Array>();
  const putStreamCalls: string[] = [];
  const getCalls: Array<{ readonly key: string; readonly range: FileStoreByteRange | undefined }> = [];
  const getStreamCalls: Array<{ readonly key: string; readonly range: FileStoreByteRange | undefined }> = [];
  let cancelledStreams = 0;
  let openStreams = 0;

  const store: FileStore = {
    async put(key, body) {
      files.set(key, body.slice());
    },
    async putStream(key, body) {
      putStreamCalls.push(key);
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
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
        files.set(key, out);
      } catch (error) {
        await reader.cancel(error).catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    },
    async get(key, range) {
      getCalls.push({ key, range });
      const data = files.get(key);
      if (data === undefined) return null;
      if (range === undefined) return data.slice();
      const valid = validateFileStoreByteRange(range);
      return data.slice(valid.offset, valid.offset + valid.length);
    },
    async getStream(key, range) {
      getStreamCalls.push({ key, range });
      const data = files.get(key);
      if (data === undefined) return null;
      const slice = range === undefined
        ? data
        : (() => {
            const valid = validateFileStoreByteRange(range);
            return data.subarray(valid.offset, valid.offset + valid.length);
          })();
      const inner = chunkedStream(slice, chunkSize);
      const innerReader = inner.getReader();
      openStreams += 1;
      let closed = false;
      const markClosed = () => {
        if (!closed) {
          closed = true;
          openStreams -= 1;
        }
      };
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const step = await innerReader.read();
          if (step.done) {
            innerReader.releaseLock();
            markClosed();
            controller.close();
            return;
          }
          controller.enqueue(step.value);
        },
        async cancel(reason) {
          cancelledStreams += 1;
          await innerReader.cancel(reason).catch(() => {});
          innerReader.releaseLock();
          markClosed();
        },
      }, { highWaterMark: 0 });
    },
    async deleteKeys(keys) {
      for (const key of keys) files.delete(key);
    },
  };

  return {
    store,
    files,
    putStreamCalls,
    getCalls,
    getStreamCalls,
    get cancelledStreams() { return cancelledStreams; },
    get openStreams() { return openStreams; },
  };
};

const bytes = (len: number, seed: number): Uint8Array =>
  new Uint8Array(len).map((_, i) => (i * 31 + seed) & 0xff);

describe('PackFileStore', () => {
  test('packs multiple writes into one object and serves sequential getStream calls from a single underlying stream', async () => {
    const spy = makeSpyFileStore(11);
    const allocatePackFileKey = vi.fn(async () => 'packs/req-1.pack');
    const pack = new PackFileStore({
      underlying: spy.store,
      allocatePackFileKey,
      virtualKeyPrefix: 'virtual/req-1/',
    });

    const a = bytes(40, 1);
    const b = bytes(55, 2);
    const c = bytes(30, 3);
    const external = bytes(16, 9);

    // Non-virtual keys pass straight through to underlying without allocating a pack.
    await pack.put('persisted/other.bin', external);
    expect(allocatePackFileKey).toHaveBeenCalledTimes(0);

    await pack.putStream('virtual/req-1/0', streamFromChunks([a.subarray(0, 17), a.subarray(17)]));
    await pack.putStream('virtual/req-1/1', streamFromChunks([b]));
    await pack.put('virtual/req-1/2', c);

    await expect(pack.getStream('virtual/req-1/0')).rejects.toThrow('before commit()');
    expect(await pack.commit()).toBe('packs/req-1.pack');
    expect(allocatePackFileKey).toHaveBeenCalledTimes(1);
    expect(spy.putStreamCalls).toEqual(['packs/req-1.pack']);
    expect(spy.files.get('packs/req-1.pack')?.byteLength).toBe(a.byteLength + b.byteLength + c.byteLength);

    // Opening all three streams up front (like a prefetch window) and draining in order reuses 1 underlying getStream.
    const s0 = await pack.getStream('virtual/req-1/0');
    const s1 = await pack.getStream('virtual/req-1/1');
    const s2 = await pack.getStream('virtual/req-1/2');
    expect(await readAll(s0!)).toEqual(a);
    expect(await readAll(s1!)).toEqual(b);
    expect(await readAll(s2!)).toEqual(c);
    expect(spy.getStreamCalls).toEqual([
      { key: 'packs/req-1.pack', range: undefined },
    ]);

    // A second pass (failover replay) opens one fresh underlying stream from offset 0.
    expect(await readAll((await pack.getStream('virtual/req-1/0'))!)).toEqual(a);
    expect(await readAll((await pack.getStream('virtual/req-1/1'))!)).toEqual(b);
    expect(await readAll((await pack.getStream('virtual/req-1/2'))!)).toEqual(c);
    expect(spy.getStreamCalls).toHaveLength(2);

    // Point reads and pass-through reads work independently.
    expect(await pack.get('virtual/req-1/1')).toEqual(b);
    expect(await pack.get('persisted/other.bin')).toEqual(external);
    expect(await pack.get('virtual/req-1/missing')).toBeNull();
    expect(await pack.getStream('virtual/req-1/missing')).toBeNull();

    await pack.close();
  });

  test('skips small forward gaps in-stream, seeks on large gaps or backward reads, and isolates concurrent readers', async () => {
    const spy = makeSpyFileStore(19);
    const pack = new PackFileStore({
      underlying: spy.store,
      allocatePackFileKey: async () => 'packs/req-2.pack',
      virtualKeyPrefix: 'virtual/req-2/',
    });

    const a = bytes(32, 1);
    const smallGap = bytes(500, 2);
    const b = bytes(48, 3);
    const largeGap = bytes(80 * 1024, 4);
    const c = bytes(40, 5);

    await pack.put('virtual/req-2/a', a);
    await pack.put('virtual/req-2/small-gap', smallGap);
    await pack.put('virtual/req-2/b', b);
    await pack.put('virtual/req-2/large-gap', largeGap);
    await pack.put('virtual/req-2/c', c);
    await pack.commit();

    // Read a, skip 500-byte smallGap -> still 1 underlying stream.
    expect(await readAll((await pack.getStream('virtual/req-2/a'))!)).toEqual(a);
    expect(await readAll((await pack.getStream('virtual/req-2/b'))!)).toEqual(b);
    expect(spy.getStreamCalls).toHaveLength(1);

    // Skip 80 KiB largeGap -> seeks via fresh ranged getStream, cancelling the
    // stale parked reader and closing the seek stream upon reaching pack EOF.
    expect(await readAll((await pack.getStream('virtual/req-2/c'))!)).toEqual(c);
    expect(spy.getStreamCalls).toHaveLength(2);
    expect(spy.openStreams).toBe(0);

    // True concurrent reads open independent underlying readers without corrupting each other.
    const [concurrentA, concurrentC] = await Promise.all([
      readAll((await pack.getStream('virtual/req-2/a'))!),
      readAll((await pack.getStream('virtual/req-2/c'))!),
    ]);
    expect(concurrentA).toEqual(a);
    expect(concurrentC).toEqual(c);

    await pack.close();
    expect(spy.openStreams).toBe(0);
  });

  test('throws when the underlying pack stream truncates before the entry end', async () => {
    const spy = makeSpyFileStore(16);
    const pack = new PackFileStore({
      underlying: spy.store,
      allocatePackFileKey: async () => 'packs/truncated.pack',
      virtualKeyPrefix: 'virtual/trunc/',
    });

    await pack.put('virtual/trunc/0', bytes(64, 5));
    await pack.commit();
    // Corrupt stored object length to simulate premature EOF.
    spy.files.set('packs/truncated.pack', spy.files.get('packs/truncated.pack')!.subarray(0, 20));

    await expect(readAll((await pack.getStream('virtual/trunc/0'))!)).rejects.toThrow('truncated');
    await pack.close();
  });

  test('cancels underlying stream cleanly on early prefix sniff cancel and skips allocation when empty', async () => {
    const spy = makeSpyFileStore(8);
    const emptyAlloc = vi.fn(async () => 'packs/never.pack');
    const emptyPack = new PackFileStore({
      underlying: spy.store,
      allocatePackFileKey: emptyAlloc,
      virtualKeyPrefix: 'virtual/empty/',
    });
    expect(await emptyPack.commit()).toBeNull();
    expect(emptyAlloc).toHaveBeenCalledTimes(0);

    const pack = new PackFileStore({
      underlying: spy.store,
      allocatePackFileKey: async () => 'packs/req-3.pack',
      virtualKeyPrefix: 'virtual/req-3/',
    });
    const payload = bytes(200, 7);
    await pack.put('virtual/req-3/0', payload);
    await pack.commit();

    const stream = await pack.getStream('virtual/req-3/0');
    const reader = stream!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual(payload.subarray(0, first.value!.byteLength));
    await reader.cancel('header sniffed');
    reader.releaseLock();
    expect(spy.cancelledStreams).toBe(1);

    await pack.close();
    expect(await pack.getStream('virtual/req-3/0')).toBeNull();
  });
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

import { FsFileStore } from '../src/fs-file-store.ts';
import { assertEquals } from '@floway-dev/test-utils';

const withTempRoot = async (fn: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'fs-file-store-'));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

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

test('deleteKeys removes exact files and ignores missing keys', () => withTempRoot(async root => {
  const store = new FsFileStore(root);
  await store.put('cleanup/a.bin', new Uint8Array([1]));
  await store.put('cleanup/ab.bin', new Uint8Array([2]));

  await store.deleteKeys(['cleanup/a.bin', 'missing.bin']);

  assertEquals(await store.get('cleanup/a.bin'), null);
  assertEquals(await store.get('cleanup/ab.bin'), new Uint8Array([2]));
}));

test('putStream and getStream round-trip multi-chunk and empty payloads across nested directories', () => withTempRoot(async root => {
  const store = new FsFileStore(root);
  const large = new Uint8Array(150 * 1024);
  for (let i = 0; i < large.byteLength; i += 1) large[i] = i & 0xff;

  await store.putStream('nested/deep/large.bin', streamFromChunks([
    large.subarray(0, 40 * 1024),
    large.subarray(40 * 1024, 100 * 1024),
    large.subarray(100 * 1024),
  ]), { contentLength: large.byteLength });

  const stream = await store.getStream('nested/deep/large.bin');
  expect(stream).not.toBeNull();
  assertEquals(await readAll(stream!), large);

  await store.putStream('nested/empty.bin', streamFromChunks([]), { contentLength: 0 });
  const emptyStream = await store.getStream('nested/empty.bin');
  expect(emptyStream).not.toBeNull();
  assertEquals(await readAll(emptyStream!), new Uint8Array(0));
}));

test('getStream returns null immediately for missing keys and closes handle cleanly on early cancel', () => withTempRoot(async root => {
  const store = new FsFileStore(root);
  assertEquals(await store.getStream('does/not/exist.bin'), null);

  const payload = new Uint8Array(200 * 1024).fill(0x5a);
  await store.put('cancel/file.bin', payload);
  const stream = await store.getStream('cancel/file.bin');
  expect(stream).not.toBeNull();

  const reader = stream!.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);
  expect(first.value!.byteLength).toBeGreaterThan(0);
  await reader.cancel('stop early');
  reader.releaseLock();

  // Handle closed cleanly; removing the file succeeds even on strict-locking OSes.
  await store.deleteKeys(['cancel/file.bin']);
  assertEquals(await store.get('cancel/file.bin'), null);
}));

test('putStream removes partial file and propagates original error on source failure or length mismatch', () => withTempRoot(async root => {
  const store = new FsFileStore(root);
  const boom = new Error('source stream failed');
  let sent = false;
  const failingStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new Uint8Array([1, 2, 3]));
        return;
      }
      controller.error(boom);
    },
  });

  await expect(store.putStream('err/partial.bin', failingStream)).rejects.toBe(boom);
  assertEquals(await store.get('err/partial.bin'), null);

  await expect(
    store.putStream('err/short.bin', streamFromChunks([new Uint8Array([1, 2])]), { contentLength: 5 }),
  ).rejects.toThrow(RangeError);
  assertEquals(await store.get('err/short.bin'), null);

  await expect(
    store.putStream('err/long.bin', streamFromChunks([new Uint8Array([1, 2, 3, 4])]), { contentLength: 2 }),
  ).rejects.toThrow(RangeError);
  assertEquals(await store.get('err/long.bin'), null);

  await expect(
    store.putStream('err/bad-len.bin', streamFromChunks([]), { contentLength: -1 }),
  ).rejects.toThrow(RangeError);
}));

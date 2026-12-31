import { afterEach, describe, expect, test, vi } from 'vitest';

import { createSetupGatedPluginStorage } from '../src/storage.ts';
import {
  PLUGIN_KV_MAX_VALUE_BYTES,
  PLUGIN_STORAGE_DEFAULT_LIST_LIMIT,
  PLUGIN_STORAGE_MAX_KEY_LENGTH,
  PLUGIN_STORAGE_MAX_LIST_LIMIT,
} from '@floway-dev/gateway-plugins-shared';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { initFileStore } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';

const createActiveStorage = (pluginId: string) => {
  const gated = createSetupGatedPluginStorage(pluginId);
  gated.activate();
  return gated.storage;
};

const streamFromChunks = (chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

const readStreamBytes = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('createSetupGatedPluginStorage', () => {
  test('isolates KV and file entries per pluginId and honors TTL expiration', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    initRepo(new InMemoryRepo());
    initFileStore(new MemoryFileStore());

    const { kv: kvA, files: filesA } = createActiveStorage('acme.alpha');
    const { kv: kvB, files: filesB } = createActiveStorage('acme.beta');

    expect(await kvA.set('token', { access: 'a1' }, { ttlMs: 500 })).toBe(1);
    expect(await kvB.set('token', { access: 'b1' })).toBe(1);

    expect(await kvA.get<{ access: string }>('token')).toEqual({
      key: 'token',
      value: { access: 'a1' },
      version: 1,
      expiresAt: 10_500,
      updatedAt: 10_000,
    });
    expect(await kvB.get<{ access: string }>('token')).toMatchObject({
      value: { access: 'b1' },
      expiresAt: null,
    });

    const putA = await filesA.put('cache/doc.txt', 'alpha-body', { ttlMs: 500 });
    const putB = await filesB.put('cache/doc.txt', new Uint8Array([1, 2, 3]), { contentType: 'application/x-custom' });
    expect(putA).toEqual({
      key: 'cache/doc.txt',
      contentType: 'text/plain; charset=utf-8',
      sizeBytes: 10,
      expiresAt: 10_500,
      updatedAt: 10_000,
    });
    expect(putB).toEqual({
      key: 'cache/doc.txt',
      contentType: 'application/x-custom',
      sizeBytes: 3,
      expiresAt: null,
      updatedAt: 10_000,
    });

    vi.advanceTimersByTime(500);

    expect(await kvA.get('token')).toBeNull();
    expect(await filesA.get('cache/doc.txt')).toBeNull();
    expect(await filesA.getStream('cache/doc.txt')).toBeNull();
    expect(await filesA.head('cache/doc.txt')).toBeNull();
    expect(await filesB.get('cache/doc.txt')).toEqual({
      ...putB,
      data: new Uint8Array([1, 2, 3]),
    });
  });

  test('supports increment ttlMode (reset vs create-only) and compareAndSet preserve/clear/reset TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    initRepo(new InMemoryRepo());
    initFileStore(new MemoryFileStore());

    const { kv } = createActiveStorage('acme.ttl');

    expect(await kv.increment('fixed', 1, { ttlMs: 500, ttlMode: 'create-only' })).toBe(1);
    expect((await kv.get<number>('fixed'))?.expiresAt).toBe(10_500);

    vi.advanceTimersByTime(300);
    expect(await kv.increment('fixed', 1, { ttlMs: 500, ttlMode: 'create-only' })).toBe(2);
    expect((await kv.get<number>('fixed'))?.expiresAt).toBe(10_500);

    expect(await kv.increment('fixed', 1, { ttlMs: 500 })).toBe(3);
    expect((await kv.get<number>('fixed'))?.expiresAt).toBe(10_800);
    vi.advanceTimersByTime(100);
    expect(await kv.increment('fixed', 1, { ttlMs: 500, ttlMode: 'reset' })).toBe(4);
    expect((await kv.get<number>('fixed'))?.expiresAt).toBe(10_900);

    expect(await kv.increment('perm', 1)).toBe(1);
    expect((await kv.get<number>('perm'))?.expiresAt).toBeNull();

    const v1 = await kv.set('doc', { step: 1 }, { ttlMs: 1_000 });
    const expectedExp = Date.now() + 1_000;
    vi.advanceTimersByTime(200);

    const casPreserve1 = await kv.compareAndSet('doc', v1, { step: 2 });
    expect(casPreserve1).toEqual({ ok: true, version: 2 });
    expect((await kv.get('doc'))?.expiresAt).toBe(expectedExp);

    const casPreserve2 = await kv.compareAndSet('doc', 2, { step: 3 }, {});
    expect(casPreserve2).toEqual({ ok: true, version: 3 });
    expect((await kv.get('doc'))?.expiresAt).toBe(expectedExp);

    const casReset = await kv.compareAndSet('doc', 3, { step: 4 }, { ttlMs: 2_000 });
    expect(casReset).toEqual({ ok: true, version: 4 });
    expect((await kv.get('doc'))?.expiresAt).toBe(Date.now() + 2_000);

    const casClear = await kv.compareAndSet('doc', 4, { step: 5 }, { ttlMs: null });
    expect(casClear).toEqual({ ok: true, version: 5 });
    expect((await kv.get('doc'))?.expiresAt).toBeNull();
  });

  test('enforces PLUGIN_KV_MAX_VALUE_BYTES (1 MiB UTF-8) on set, setIfAbsent, and compareAndSet', async () => {
    initRepo(new InMemoryRepo());
    initFileStore(new MemoryFileStore());

    const { kv } = createActiveStorage('acme.size');

    const exactMaxAscii = 'a'.repeat(PLUGIN_KV_MAX_VALUE_BYTES - 2);
    const v1 = await kv.set('exact', exactMaxAscii);
    expect(v1).toBe(1);
    expect((await kv.get<string>('exact'))?.value.length).toBe(PLUGIN_KV_MAX_VALUE_BYTES - 2);

    const overAscii = 'a'.repeat(PLUGIN_KV_MAX_VALUE_BYTES - 1);
    await expect(kv.set('over-ascii', overAscii)).rejects.toThrow(RangeError);
    await expect(kv.setIfAbsent('over-ascii', overAscii)).rejects.toThrow(RangeError);
    await expect(kv.compareAndSet('exact', v1, overAscii)).rejects.toThrow(RangeError);

    // Multi-byte UTF-8: 349_525 CJK chars have length 349_527 (< 1 MiB UTF-16)
    // but 349_525 * 3 + 2 = 1_048_577 UTF-8 bytes (> 1 MiB).
    const fitCjk = '中'.repeat(349_524);
    expect(await kv.setIfAbsent('fit-cjk', fitCjk)).toEqual({ ok: true, version: 1 });

    const overCjk = '中'.repeat(349_525);
    await expect(kv.set('over-cjk', overCjk)).rejects.toThrow(RangeError);
  });

  test('paginates kv.list and files.list via exclusive cursor with default and max limits', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    initFileStore(new MemoryFileStore());

    const { kv, files } = createActiveStorage('acme.page');
    for (const suffix of ['a', 'b', 'c', 'd', 'e']) {
      await kv.set(`item/${suffix}`, suffix);
      await files.put(`blob/${suffix}`, suffix);
    }

    const kvCollected: string[] = [];
    let kvCursor: string | undefined;
    let kvPages = 0;
    for (;;) {
      const page = await kv.list<string>({
        prefix: 'item/',
        limit: 2,
        ...(kvCursor !== undefined ? { cursor: kvCursor } : {}),
      });
      kvPages += 1;
      kvCollected.push(...page.items.map(item => item.key));
      if (page.nextCursor === null) break;
      kvCursor = page.nextCursor;
    }
    expect(kvCollected).toEqual(['item/a', 'item/b', 'item/c', 'item/d', 'item/e']);
    expect(kvPages).toBe(3);

    const fileCollected: string[] = [];
    let fileCursor: string | undefined;
    for (;;) {
      const page = await files.list({
        prefix: 'blob/',
        limit: 2,
        ...(fileCursor !== undefined ? { cursor: fileCursor } : {}),
      });
      fileCollected.push(...page.items.map(item => item.key));
      if (page.nextCursor === null) break;
      fileCursor = page.nextCursor;
    }
    expect(fileCollected).toEqual(['blob/a', 'blob/b', 'blob/c', 'blob/d', 'blob/e']);

    const kvListSpy = vi.spyOn(repo.pluginStorage, 'kvList');
    await kv.list();
    expect(kvListSpy).toHaveBeenLastCalledWith(
      'acme.page',
      { limit: PLUGIN_STORAGE_DEFAULT_LIST_LIMIT },
      expect.any(Number),
    );
    await kv.list({ limit: PLUGIN_STORAGE_MAX_LIST_LIMIT });
    expect(kvListSpy).toHaveBeenLastCalledWith(
      'acme.page',
      { limit: PLUGIN_STORAGE_MAX_LIST_LIMIT },
      expect.any(Number),
    );
  });

  test('resolves getRepo() and getFileStore() dynamically on every operation across binding swaps', async () => {
    const repo1 = new InMemoryRepo();
    const files1 = new MemoryFileStore();
    initRepo(repo1);
    initFileStore(files1);

    const { kv, files } = createActiveStorage('acme.dynamic');

    await kv.set('state', 'from-req-1');
    await files.put('blob', 'body-1');
    expect((await kv.get('state'))?.value).toBe('from-req-1');
    expect(new TextDecoder().decode((await files.get('blob'))!.data)).toBe('body-1');

    const repo2 = new InMemoryRepo();
    const files2 = new MemoryFileStore();
    initRepo(repo2);
    initFileStore(files2);

    expect(await kv.get('state')).toBeNull();
    expect(await files.get('blob')).toBeNull();

    await kv.set('state', 'from-req-2');
    await files.put('blob', 'body-2');
    expect((await kv.get('state'))?.value).toBe('from-req-2');
    expect(new TextDecoder().decode((await files.get('blob'))!.data)).toBe('body-2');

    expect((await repo1.pluginStorage.kvGet('acme.dynamic', 'state', Date.now()))?.valueJson).toBe('"from-req-1"');
  });

  test('supports files.putStream, files.getStream, byte ranges, overwrite retirement, and stream/DB abort cleanup', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);

    const repo = new InMemoryRepo();
    const fileStore = new MemoryFileStore();
    initRepo(repo);
    initFileStore(fileStore);

    const { files } = createActiveStorage('acme.stream');

    const meta1 = await files.putStream(
      'video.bin',
      streamFromChunks([
        new Uint8Array([0, 1, 2, 3]),
        new Uint8Array(0),
        new Uint8Array([4, 5, 6, 7, 8, 9]),
      ]),
      { ttlMs: 10_000 },
    );
    expect(meta1).toEqual({
      key: 'video.bin',
      contentType: 'application/octet-stream',
      sizeBytes: 10,
      expiresAt: 30_000,
      updatedAt: 20_000,
    });
    const v1StorageKey = (await repo.pluginStorage.fileGet('acme.stream', 'video.bin', 20_000))!.storageKey;

    const emptyMeta = await files.putStream('empty.bin', streamFromChunks([]), { contentType: 'application/x-empty' });
    expect(emptyMeta).toMatchObject({
      key: 'empty.bin',
      contentType: 'application/x-empty',
      sizeBytes: 0,
      expiresAt: null,
    });
    const emptyStream = await files.getStream('empty.bin');
    expect(emptyStream?.sizeBytes).toBe(0);
    expect(await readStreamBytes(emptyStream!.body)).toEqual(new Uint8Array(0));

    const rangeBuffered = await files.get('video.bin', { range: { offset: 3, length: 4 } });
    expect(rangeBuffered).toEqual({
      ...meta1,
      sizeBytes: 10,
      data: new Uint8Array([3, 4, 5, 6]),
    });

    const fullStreamEntry = await files.getStream('video.bin');
    expect(fullStreamEntry).toMatchObject(meta1);
    expect(await readStreamBytes(fullStreamEntry!.body)).toEqual(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));

    const rangeStreamEntry = await files.getStream('video.bin', { range: { offset: 6, length: 3 } });
    expect(rangeStreamEntry).toMatchObject({
      ...meta1,
      sizeBytes: 10,
    });
    expect(await readStreamBytes(rangeStreamEntry!.body)).toEqual(new Uint8Array([6, 7, 8]));

    const deleteSpy = vi.spyOn(fileStore, 'deleteKeys');
    const abortingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([99, 98]));
        controller.error(new Error('upstream stream aborted'));
      },
    });
    await expect(files.putStream('video.bin', abortingStream)).rejects.toThrow('upstream stream aborted');
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    const abortedKey = deleteSpy.mock.calls[0]![0]![0]!;
    expect(abortedKey).not.toBe(v1StorageKey);
    expect(await fileStore.get(abortedKey)).toBeNull();
    expect((await files.get('video.bin'))?.data).toEqual(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));

    const badChunkStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue('not-bytes' as unknown as Uint8Array);
        controller.close();
      },
    });
    await expect(files.putStream('video.bin', badChunkStream)).rejects.toThrow(TypeError);
    expect(deleteSpy).toHaveBeenCalledTimes(2);

    const putStreamSpy = vi.spyOn(fileStore, 'putStream');
    vi.spyOn(repo.pluginStorage, 'filePut').mockRejectedValueOnce(new Error('DB stream commit failed'));
    await expect(
      files.putStream('video.bin', streamFromChunks([new Uint8Array([42])])),
    ).rejects.toThrow('DB stream commit failed');
    const failedDbKey = putStreamSpy.mock.calls.at(-1)![0];
    expect(failedDbKey).not.toBe(v1StorageKey);
    expect(await fileStore.get(failedDbKey)).toBeNull();
    expect((await files.get('video.bin'))?.data).toEqual(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));

    const meta2 = await files.putStream('video.bin', streamFromChunks([new Uint8Array([10, 20, 30])]), {
      contentType: 'video/mp4',
    });
    expect(meta2).toMatchObject({
      key: 'video.bin',
      contentType: 'video/mp4',
      sizeBytes: 3,
      expiresAt: null,
    });
    const retired = await repo.spilledFiles.claimCollectible('claim-stream-overwrite', 30_000, 0, 10);
    expect(retired).toEqual([v1StorageKey]);
  });

  test('allocates unique UUID blob keys under plugins-data/<pluginId>/ and supports head/delete/list', async () => {
    const repo = new InMemoryRepo();
    const fileStore = new MemoryFileStore();
    initRepo(repo);
    initFileStore(fileStore);

    const { files } = createActiveStorage('acme.files');
    const trickyKey = '../weird/%key?x=1&emoji=🚀';

    await files.put(trickyKey, new Uint8Array([9, 8, 7]));
    const storedV1 = await repo.pluginStorage.fileGet('acme.files', trickyKey, Date.now());
    expect(storedV1?.storageKey).toMatch(/^plugins-data\/acme\.files\/[0-9a-f-]{36}$/);
    const storageKeyV1 = storedV1!.storageKey;
    expect(await fileStore.get(storageKeyV1)).toEqual(new Uint8Array([9, 8, 7]));

    const getSpy = vi.spyOn(fileStore, 'get');
    const head = await files.head(trickyKey);
    expect(head).toMatchObject({
      key: trickyKey,
      contentType: 'application/octet-stream',
      sizeBytes: 3,
    });
    expect(getSpy).not.toHaveBeenCalled();

    expect(await files.list({ prefix: '../weird/' })).toEqual({ items: [head], nextCursor: null });

    await fileStore.deleteKeys([storageKeyV1]);
    expect(await files.get(trickyKey)).toBeNull();
    expect(await files.getStream(trickyKey)).toBeNull();

    await files.put(trickyKey, 'restored');
    const storedV2 = await repo.pluginStorage.fileGet('acme.files', trickyKey, Date.now());
    expect(storedV2?.storageKey).toMatch(/^plugins-data\/acme\.files\/[0-9a-f-]{36}$/);
    expect(storedV2!.storageKey).not.toBe(storageKeyV1);
    const storageKeyV2 = storedV2!.storageKey;

    expect(await files.delete(trickyKey)).toBe(true);
    expect(await files.delete(trickyKey)).toBe(false);
    expect(await fileStore.get(storageKeyV2)).toBeNull();
  });

  test('preserves existing v1 metadata and blob on failed overwrite while deleting only the uncommitted v2 blob', async () => {
    const repo = new InMemoryRepo();
    const fileStore = new MemoryFileStore();
    initRepo(repo);
    initFileStore(fileStore);

    const { files } = createActiveStorage('acme.overwrite');
    await files.put('report.bin', new Uint8Array([1, 2, 3]), { contentType: 'application/octet-stream' });
    const v1StorageKey = (await repo.pluginStorage.fileGet('acme.overwrite', 'report.bin', Date.now()))!.storageKey;

    const putSpy = vi.spyOn(fileStore, 'put');
    vi.spyOn(repo.pluginStorage, 'filePut').mockRejectedValueOnce(new Error('DB overwrite failed'));
    await expect(files.put('report.bin', new Uint8Array([4, 5, 6]))).rejects.toThrow('DB overwrite failed');

    const failedV2StorageKey = putSpy.mock.calls.at(-1)![0];
    expect(failedV2StorageKey).not.toBe(v1StorageKey);
    expect(await fileStore.get(failedV2StorageKey)).toBeNull();
    expect(await fileStore.get(v1StorageKey)).toEqual(new Uint8Array([1, 2, 3]));
    expect(await files.get('report.bin')).toMatchObject({
      key: 'report.bin',
      sizeBytes: 3,
      data: new Uint8Array([1, 2, 3]),
    });
  });

  test('never deletes a newly-put live blob when an older files.delete interleaves with files.put', async () => {
    const repo = new InMemoryRepo();
    const fileStore = new MemoryFileStore();
    initRepo(repo);
    initFileStore(fileStore);

    const { files } = createActiveStorage('acme.race');

    await files.put('shared.txt', 'v1');
    const v1Key = (await repo.pluginStorage.fileGet('acme.race', 'shared.txt', Date.now()))!.storageKey;

    let releaseDelete!: () => void;
    const deleteReachedStore = new Promise<void>(resolve => {
      const origDeleteKeys = fileStore.deleteKeys.bind(fileStore);
      vi.spyOn(fileStore, 'deleteKeys').mockImplementationOnce(async keys => {
        resolve();
        await new Promise<void>(r => { releaseDelete = r; });
        await origDeleteKeys(keys);
      });
    });

    const deletePromise = files.delete('shared.txt');
    await deleteReachedStore;
    await files.put('shared.txt', 'v2');
    const v2Key = (await repo.pluginStorage.fileGet('acme.race', 'shared.txt', Date.now()))!.storageKey;
    expect(v2Key).not.toBe(v1Key);

    releaseDelete();
    expect(await deletePromise).toBe(true);
    expect(await fileStore.get(v1Key)).toBeNull();
    expect(new TextDecoder().decode((await files.get('shared.txt'))!.data)).toBe('v2');
  });

  test('validates keys, ttlMs, ttlMode, options objects, list cursor/limit, JSON values, expectedVersion, delta, range, and stream payloads loudly', async () => {
    initRepo(new InMemoryRepo());
    initFileStore(new MemoryFileStore());

    const gated = createSetupGatedPluginStorage('acme.inactive');
    await expect(gated.storage.files.getStream('k')).rejects.toThrow(Error);
    await expect(gated.storage.files.putStream('k', streamFromChunks([]))).rejects.toThrow(Error);

    const { kv, files } = createActiveStorage('acme.validate');

    await expect(kv.get('')).rejects.toThrow(RangeError);
    await expect(kv.get('a'.repeat(PLUGIN_STORAGE_MAX_KEY_LENGTH + 1))).rejects.toThrow(RangeError);
    await expect(kv.get('bad\0key')).rejects.toThrow(RangeError);
    await expect(kv.get(123 as unknown as string)).rejects.toThrow(TypeError);

    await expect(kv.set('k', 'v', { ttlMs: 0 })).rejects.toThrow(RangeError);
    await expect(kv.set('k', 'v', { ttlMs: 1.5 })).rejects.toThrow(RangeError);
    await expect(kv.set('k', 'v', { ttlMs: Number.MAX_SAFE_INTEGER })).rejects.toThrow(RangeError);
    await expect(kv.set('k', 'v', { ttlMs: '100' as unknown as number })).rejects.toThrow(TypeError);

    await expect(kv.compareAndSet('k', 1, 'v', { ttlMs: 0 })).rejects.toThrow(RangeError);

    await expect(kv.increment('k', 1, { ttlMode: 'create-only' })).rejects.toThrow(TypeError);
    await expect(kv.increment('k', 1, { ttlMs: 1000, ttlMode: 'invalid' as never })).rejects.toThrow(TypeError);

    await expect(kv.set('k', 'v', null as never)).rejects.toThrow(TypeError);
    await expect(kv.set('k', 'v', 1000 as never)).rejects.toThrow(TypeError);
    await expect(kv.set('k', 'v', [] as never)).rejects.toThrow(TypeError);
    await expect(kv.compareAndSet('k', 1, 'v', 1000 as never)).rejects.toThrow(TypeError);
    await expect(kv.increment('k', 1, 1000 as never)).rejects.toThrow(TypeError);
    await expect(kv.list(1000 as never)).rejects.toThrow(TypeError);
    await expect(files.put('f', 'v', 1000 as never)).rejects.toThrow(TypeError);
    await expect(files.putStream('f', streamFromChunks([]), 1000 as never)).rejects.toThrow(TypeError);
    await expect(files.get('f', 1000 as never)).rejects.toThrow(TypeError);

    await expect(kv.set('k', undefined)).rejects.toThrow(TypeError);
    await expect(kv.set('k', Number.NaN)).rejects.toThrow(RangeError);

    await expect(kv.compareAndSet('k', 0, 'v')).rejects.toThrow(RangeError);
    await expect(kv.compareAndSet('k', 1.5, 'v')).rejects.toThrow(RangeError);
    await expect(kv.increment('k', Number.NaN)).rejects.toThrow(RangeError);
    await expect(kv.increment('k', '1' as unknown as number)).rejects.toThrow(TypeError);

    await expect(kv.list({ limit: 0 })).rejects.toThrow(RangeError);
    await expect(kv.list({ limit: 1.5 })).rejects.toThrow(RangeError);
    await expect(kv.list({ limit: PLUGIN_STORAGE_MAX_LIST_LIMIT + 1 })).rejects.toThrow(RangeError);
    await expect(kv.list({ prefix: 'bad\0prefix' })).rejects.toThrow(RangeError);
    await expect(kv.list({ prefix: 42 as unknown as string })).rejects.toThrow(TypeError);
    await expect(kv.list({ cursor: '' })).rejects.toThrow(RangeError);

    await expect(files.put('f', 123 as unknown as Uint8Array)).rejects.toThrow(TypeError);
    await expect(files.put('f', 'ok', { contentType: '   ' })).rejects.toThrow(TypeError);
    await expect(files.putStream('f', 'not-a-stream' as unknown as ReadableStream<Uint8Array>)).rejects.toThrow(TypeError);
    await expect(files.putStream('f', streamFromChunks([]), { ttlMs: 0 })).rejects.toThrow(RangeError);

    await expect(files.get('missing', { range: null as never })).rejects.toThrow(TypeError);
    await expect(files.get('missing', { range: [] as never })).rejects.toThrow(TypeError);
    await expect(files.get('missing', { range: { offset: '0' as never, length: 1 } })).rejects.toThrow(TypeError);
    await expect(files.get('missing', { range: { offset: -1, length: 1 } })).rejects.toThrow(RangeError);
    await expect(files.getStream('missing', { range: { offset: 0.5, length: 1 } })).rejects.toThrow(RangeError);
    await expect(
      files.getStream('missing', { range: { offset: Number.MAX_SAFE_INTEGER, length: 1 } }),
    ).rejects.toThrow(RangeError);
  });
});

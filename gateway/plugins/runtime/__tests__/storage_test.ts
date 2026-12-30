import { afterEach, describe, expect, test, vi } from 'vitest';

import { createSetupGatedPluginStorage } from '../src/storage.ts';
import { PLUGIN_STORAGE_MAX_KEY_LENGTH } from '@floway-dev/gateway-plugins-shared';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { initFileStore } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';

const createActiveStorage = (pluginId: string) => {
  const gated = createSetupGatedPluginStorage(pluginId);
  gated.activate();
  return gated.storage;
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
    expect(await filesA.head('cache/doc.txt')).toBeNull();
    expect(await filesB.get('cache/doc.txt')).toEqual({
      ...putB,
      data: new Uint8Array([1, 2, 3]),
    });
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

    expect(await files.list({ prefix: '../weird/' })).toEqual([head]);

    await fileStore.deleteKeys([storageKeyV1]);
    expect(await files.get(trickyKey)).toBeNull();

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

  test('never deletes a newly-put live blob when an older files.delete or fileDeleteExpired interleaves with files.put', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    const repo = new InMemoryRepo();
    const fileStore = new MemoryFileStore();
    initRepo(repo);
    initFileStore(fileStore);

    const { files } = createActiveStorage('acme.race');

    // 1. Concurrent files.delete pauses after DB row deletion; files.put commits v2;
    //    files.delete then executes fileStore.deleteKeys([v1StorageKey]).
    await files.put('shared.txt', 'v1');
    const v1Key = (await repo.pluginStorage.fileGet('acme.race', 'shared.txt', 10_000))!.storageKey;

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
    const v2Key = (await repo.pluginStorage.fileGet('acme.race', 'shared.txt', 10_000))!.storageKey;
    expect(v2Key).not.toBe(v1Key);

    releaseDelete();
    expect(await deletePromise).toBe(true);
    expect(await fileStore.get(v1Key)).toBeNull();
    expect(new TextDecoder().decode((await files.get('shared.txt'))!.data)).toBe('v2');

    // 2. fileDeleteExpired removes expired metadata for expiring.txt, a concurrent
    //    files.put writes a fresh blob, and the sweep then calls fileStore.deleteKeys(expiredKeys).
    await files.put('expiring.txt', 'old-expiring', { ttlMs: 500 });
    const oldExpiringKey = (await repo.pluginStorage.fileGet('acme.race', 'expiring.txt', 10_000))!.storageKey;
    vi.advanceTimersByTime(500);

    const expiredKeys = await repo.pluginStorage.fileDeleteExpired(Date.now(), 100);
    expect(expiredKeys).toEqual([oldExpiringKey]);

    await files.put('expiring.txt', 'fresh-blob', { ttlMs: 5_000 });
    const freshKey = (await repo.pluginStorage.fileGet('acme.race', 'expiring.txt', Date.now()))!.storageKey;
    expect(freshKey).not.toBe(oldExpiringKey);

    await fileStore.deleteKeys(expiredKeys);
    expect(await fileStore.get(oldExpiringKey)).toBeNull();
    expect(new TextDecoder().decode((await files.get('expiring.txt'))!.data)).toBe('fresh-blob');
  });

  test('validates keys, ttlMs, options objects, list options, JSON values, expectedVersion, delta, and file payloads loudly', async () => {
    initRepo(new InMemoryRepo());
    initFileStore(new MemoryFileStore());

    const { kv, files } = createActiveStorage('acme.validate');

    await expect(kv.get('')).rejects.toThrow(RangeError);
    await expect(kv.get('a'.repeat(PLUGIN_STORAGE_MAX_KEY_LENGTH + 1))).rejects.toThrow(RangeError);
    await expect(kv.get('bad\0key')).rejects.toThrow(RangeError);
    await expect(kv.get(123 as unknown as string)).rejects.toThrow(TypeError);

    await expect(kv.set('k', 'v', { ttlMs: 0 })).rejects.toThrow(RangeError);
    await expect(kv.set('k', 'v', { ttlMs: 1.5 })).rejects.toThrow(RangeError);
    await expect(kv.set('k', 'v', { ttlMs: Number.MAX_SAFE_INTEGER })).rejects.toThrow(RangeError);
    await expect(kv.set('k', 'v', { ttlMs: '100' as unknown as number })).rejects.toThrow(TypeError);

    await expect(kv.set('k', 'v', null as never)).rejects.toThrow(TypeError);
    await expect(kv.set('k', 'v', 1000 as never)).rejects.toThrow(TypeError);
    await expect(kv.set('k', 'v', [] as never)).rejects.toThrow(TypeError);
    await expect(kv.setIfAbsent('k', 'v', 1000 as never)).rejects.toThrow(TypeError);
    await expect(kv.compareAndSet('k', 1, 'v', 1000 as never)).rejects.toThrow(TypeError);
    await expect(kv.increment('k', 1, 1000 as never)).rejects.toThrow(TypeError);
    await expect(kv.list(1000 as never)).rejects.toThrow(TypeError);
    await expect(files.put('f', 'v', 1000 as never)).rejects.toThrow(TypeError);
    await expect(files.list(1000 as never)).rejects.toThrow(TypeError);

    await expect(kv.set('k', undefined)).rejects.toThrow(TypeError);
    await expect(kv.set('k', Number.NaN)).rejects.toThrow(RangeError);

    await expect(kv.compareAndSet('k', 0, 'v')).rejects.toThrow(RangeError);
    await expect(kv.compareAndSet('k', 1.5, 'v')).rejects.toThrow(RangeError);
    await expect(kv.increment('k', Number.NaN)).rejects.toThrow(RangeError);
    await expect(kv.increment('k', '1' as unknown as number)).rejects.toThrow(TypeError);

    await expect(kv.list({ limit: 0 })).rejects.toThrow(RangeError);
    await expect(kv.list({ limit: 1.5 })).rejects.toThrow(RangeError);
    await expect(kv.list({ prefix: 'bad\0prefix' })).rejects.toThrow(RangeError);
    await expect(kv.list({ prefix: 42 as unknown as string })).rejects.toThrow(TypeError);

    await expect(files.put('f', 123 as unknown as Uint8Array)).rejects.toThrow(TypeError);
    await expect(files.put('f', 'ok', { contentType: '   ' })).rejects.toThrow(TypeError);
  });
});

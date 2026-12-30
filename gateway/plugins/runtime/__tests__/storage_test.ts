import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  createPluginFileStore,
  createPluginKvStore,
  PLUGIN_STORAGE_MAX_KEY_LENGTH,
} from '../src/storage.ts';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { initFileStore, sha256Hex } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('createPluginKvStore & createPluginFileStore', () => {
  test('isolates KV and file entries per pluginId and honors TTL expiration', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    initRepo(new InMemoryRepo());
    initFileStore(new MemoryFileStore());

    const kvA = createPluginKvStore('acme.alpha');
    const kvB = createPluginKvStore('acme.beta');
    const filesA = createPluginFileStore('acme.alpha');
    const filesB = createPluginFileStore('acme.beta');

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

    const kv = createPluginKvStore('acme.dynamic');
    const files = createPluginFileStore('acme.dynamic');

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

  test('hashes arbitrary file keys under plugins-data/<pluginId>/<sha256>, supports head/delete/list, and rolls back uncommitted blobs on DB write error', async () => {
    const repo = new InMemoryRepo();
    const fileStore = new MemoryFileStore();
    initRepo(repo);
    initFileStore(fileStore);

    const files = createPluginFileStore('acme.files');
    const trickyKey = '../weird/%key?x=1&emoji=🚀';
    const expectedStorageKey = `plugins-data/acme.files/${await sha256Hex(new TextEncoder().encode(trickyKey))}`;

    await files.put(trickyKey, new Uint8Array([9, 8, 7]));
    expect(await fileStore.get(expectedStorageKey)).toEqual(new Uint8Array([9, 8, 7]));

    const getSpy = vi.spyOn(fileStore, 'get');
    const head = await files.head(trickyKey);
    expect(head).toMatchObject({
      key: trickyKey,
      contentType: 'application/octet-stream',
      sizeBytes: 3,
    });
    expect(getSpy).not.toHaveBeenCalled();

    expect(await files.list({ prefix: '../weird/' })).toEqual([head]);

    await fileStore.deleteKeys([expectedStorageKey]);
    expect(await files.get(trickyKey)).toBeNull();

    await files.put(trickyKey, 'restored');
    expect(await files.delete(trickyKey)).toBe(true);
    expect(await files.delete(trickyKey)).toBe(false);
    expect(await fileStore.get(expectedStorageKey)).toBeNull();

    const orphanKey = 'will-fail';
    const orphanStorageKey = `plugins-data/acme.files/${await sha256Hex(new TextEncoder().encode(orphanKey))}`;
    vi.spyOn(repo.pluginStorage, 'filePut').mockRejectedValueOnce(new Error('DB write failed'));
    await expect(files.put(orphanKey, 'orphan-bytes')).rejects.toThrow('DB write failed');
    expect(await fileStore.get(orphanStorageKey)).toBeNull();
  });

  test('validates keys, ttlMs, list options, JSON values, expectedVersion, delta, and file payloads loudly', async () => {
    initRepo(new InMemoryRepo());
    initFileStore(new MemoryFileStore());

    const kv = createPluginKvStore('acme.validate');
    const files = createPluginFileStore('acme.validate');

    await expect(kv.get('')).rejects.toThrow(RangeError);
    await expect(kv.get('a'.repeat(PLUGIN_STORAGE_MAX_KEY_LENGTH + 1))).rejects.toThrow(RangeError);
    await expect(kv.get('bad\0key')).rejects.toThrow(RangeError);
    await expect(kv.get(123 as unknown as string)).rejects.toThrow(TypeError);

    await expect(kv.set('k', 'v', { ttlMs: 0 })).rejects.toThrow(RangeError);
    await expect(kv.set('k', 'v', { ttlMs: 1.5 })).rejects.toThrow(RangeError);
    await expect(kv.set('k', 'v', { ttlMs: Number.MAX_SAFE_INTEGER })).rejects.toThrow(RangeError);
    await expect(kv.set('k', 'v', { ttlMs: '100' as unknown as number })).rejects.toThrow(TypeError);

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

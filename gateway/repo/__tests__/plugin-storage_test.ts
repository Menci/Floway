import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Repo } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

const DEFAULT_LIMIT = 100;

const runSharedContract = (label: string, createRepo: () => Promise<Repo>) => {
  describe(`PluginStorageRepo (${label})`, () => {
    test('kv CRUD tracks versions, lazy-filters TTL boundaries, and resets version after expiry', async () => {
      const repo = await createRepo();

      expect(await repo.pluginStorage.kvGet('plugin.a', 'k1', 1000)).toBeNull();

      expect(await repo.pluginStorage.kvSet('plugin.a', 'k1', '{"v":1}', 2000, 1000)).toBe(1);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'k1', 1999)).toEqual({
        key: 'k1',
        valueJson: '{"v":1}',
        version: 1,
        expiresAt: 2000,
        updatedAt: 1000,
      });

      expect(await repo.pluginStorage.kvSet('plugin.a', 'k1', '{"v":2}', 3000, 1500)).toBe(2);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'k1', 2999)).toEqual({
        key: 'k1',
        valueJson: '{"v":2}',
        version: 2,
        expiresAt: 3000,
        updatedAt: 1500,
      });

      expect(await repo.pluginStorage.kvGet('plugin.a', 'k1', 3000)).toBeNull();

      expect(await repo.pluginStorage.kvSet('plugin.a', 'k1', '"fresh"', null, 3000)).toBe(1);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'k1', 9_999_999)).toEqual({
        key: 'k1',
        valueJson: '"fresh"',
        version: 1,
        expiresAt: null,
        updatedAt: 3000,
      });
    });

    test('kvSetIfAbsent inserts fresh, rejects live conflicts, and overwrites expired rows', async () => {
      const repo = await createRepo();

      expect(await repo.pluginStorage.kvSetIfAbsent('plugin.a', 'lock', '"owner-1"', 2000, 1000)).toEqual({
        ok: true,
        version: 1,
      });

      expect(await repo.pluginStorage.kvSetIfAbsent('plugin.a', 'lock', '"owner-2"', 5000, 1500)).toEqual({
        ok: false,
      });
      expect(await repo.pluginStorage.kvGet('plugin.a', 'lock', 1500)).toMatchObject({
        valueJson: '"owner-1"',
        version: 1,
        expiresAt: 2000,
      });

      expect(await repo.pluginStorage.kvSetIfAbsent('plugin.a', 'lock', '"owner-2"', 5000, 2000)).toEqual({
        ok: true,
        version: 1,
      });
      expect(await repo.pluginStorage.kvGet('plugin.a', 'lock', 2000)).toMatchObject({
        valueJson: '"owner-2"',
        version: 1,
        expiresAt: 5000,
      });
    });

    test('kvCompareAndSet preserves, resets, or clears TTL and rejects missing, stale, or expired rows', async () => {
      const repo = await createRepo();

      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'cfg', 1, '"x"', undefined, 1000)).toEqual({
        ok: false,
      });

      const v1 = await repo.pluginStorage.kvSet('plugin.a', 'cfg', '"v1"', 3000, 1000);
      expect(v1).toBe(1);

      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'cfg', 2, '"wrong"', undefined, 1500)).toEqual({
        ok: false,
      });

      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'cfg', 1, '"v2"', undefined, 1500)).toEqual({
        ok: true,
        version: 2,
      });
      expect(await repo.pluginStorage.kvGet('plugin.a', 'cfg', 1500)).toEqual({
        key: 'cfg',
        valueJson: '"v2"',
        version: 2,
        expiresAt: 3000,
        updatedAt: 1500,
      });

      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'cfg', 2, '"v3"', 4000, 2000)).toEqual({
        ok: true,
        version: 3,
      });
      expect(await repo.pluginStorage.kvGet('plugin.a', 'cfg', 2000)).toEqual({
        key: 'cfg',
        valueJson: '"v3"',
        version: 3,
        expiresAt: 4000,
        updatedAt: 2000,
      });

      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'cfg', 3, '"v4"', null, 2500)).toEqual({
        ok: true,
        version: 4,
      });
      expect(await repo.pluginStorage.kvGet('plugin.a', 'cfg', 99_999)).toEqual({
        key: 'cfg',
        valueJson: '"v4"',
        version: 4,
        expiresAt: null,
        updatedAt: 2500,
      });

      await repo.pluginStorage.kvSet('plugin.a', 'exp', '"v1"', 4000, 1000);
      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'exp', 1, '"v2"', undefined, 4000)).toEqual({
        ok: false,
      });
    });

    test('kvIncrement supports null, reset, and create-only TTL modes, resets expired rows, and rejects non-numbers or overflow', async () => {
      const repo = await createRepo();

      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'counter', 5, { expiresAt: 5000, mode: 'reset' }, 1000)).toBe(5);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'counter', 1000)).toMatchObject({
        valueJson: '5',
        version: 1,
        expiresAt: 5000,
      });

      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'counter', -1.5, null, 2000)).toBe(3.5);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'counter', 2000)).toMatchObject({
        version: 2,
        expiresAt: 5000,
      });

      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'counter', -3.5, { expiresAt: 9000, mode: 'reset' }, 3000)).toBe(0);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'counter', 3000)).toMatchObject({
        version: 3,
        expiresAt: 9000,
      });

      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'counter', 7, null, 9000)).toBe(7);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'counter', 9000)).toEqual({
        key: 'counter',
        valueJson: '7',
        version: 1,
        expiresAt: null,
        updatedAt: 9000,
      });

      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'counter', 2, { expiresAt: 20_000, mode: 'create-only' }, 9500)).toBe(9);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'counter', 9500)).toMatchObject({
        valueJson: '9',
        version: 2,
        expiresAt: null,
      });

      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'fixed-win', 1, { expiresAt: 5000, mode: 'create-only' }, 1000)).toBe(1);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'fixed-win', 1000)).toMatchObject({
        valueJson: '1',
        version: 1,
        expiresAt: 5000,
      });
      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'fixed-win', 1, { expiresAt: 8000, mode: 'create-only' }, 3000)).toBe(2);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'fixed-win', 3000)).toMatchObject({
        valueJson: '2',
        version: 2,
        expiresAt: 5000,
      });
      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'fixed-win', 1, { expiresAt: 9000, mode: 'create-only' }, 5000)).toBe(1);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'fixed-win', 5000)).toMatchObject({
        valueJson: '1',
        version: 1,
        expiresAt: 9000,
      });

      await repo.pluginStorage.kvSet('plugin.a', 'bool-val', 'true', 5000, 1000);
      await expect(
        repo.pluginStorage.kvIncrement('plugin.a', 'bool-val', 1, { expiresAt: 9000, mode: 'create-only' }, 1100),
      ).rejects.toThrow(TypeError);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'bool-val', 1100)).toMatchObject({
        valueJson: 'true',
        version: 1,
        expiresAt: 5000,
      });

      expect(
        await repo.pluginStorage.kvIncrement('plugin.a', 'bool-val', 4, { expiresAt: 8000, mode: 'create-only' }, 5000),
      ).toBe(4);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'bool-val', 5000)).toMatchObject({
        valueJson: '4',
        version: 1,
        expiresAt: 8000,
      });

      await repo.pluginStorage.kvSet('plugin.a', 'huge', JSON.stringify(1e308), null, 1000);
      await expect(repo.pluginStorage.kvIncrement('plugin.a', 'huge', 1e308, null, 1100)).rejects.toThrow(TypeError);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'huge', 1100)).toMatchObject({
        valueJson: JSON.stringify(1e308),
        version: 1,
      });
    });

    test('kvDelete reports live deletions only and physically cleans up expired rows', async () => {
      const repo = await createRepo();

      expect(await repo.pluginStorage.kvDelete('plugin.a', 'missing', 1000)).toBe(false);

      await repo.pluginStorage.kvSet('plugin.a', 'live', '1', 5000, 1000);
      expect(await repo.pluginStorage.kvDelete('plugin.a', 'live', 2000)).toBe(true);
      expect(await repo.pluginStorage.kvDelete('plugin.a', 'live', 2000)).toBe(false);

      await repo.pluginStorage.kvSet('plugin.a', 'exp', '1', 2000, 1000);
      expect(await repo.pluginStorage.kvDelete('plugin.a', 'exp', 2000)).toBe(false);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'exp', 0)).toBeNull();
    });

    test('kvList isolates plugins, treats prefix wildcards literally, orders by UTF-8 key, and paginates via exclusive cursor', async () => {
      const repo = await createRepo();

      await repo.pluginStorage.kvSet('plugin.a', 'p%1/b', '"b"', null, 1000);
      await repo.pluginStorage.kvSet('plugin.a', 'p%1/a', '"a"', 5000, 1000);
      await repo.pluginStorage.kvSet('plugin.a', 'p%1/c', '"c"', null, 1000);
      await repo.pluginStorage.kvSet('plugin.a', 'p%1/expired', '"x"', 2000, 1000);
      await repo.pluginStorage.kvSet('plugin.a', 'pX1/c', '"c"', null, 1000);
      await repo.pluginStorage.kvSet('plugin.a', 'P%1/upper', '"u"', null, 1000);
      await repo.pluginStorage.kvSet('plugin.b', 'p%1/other', '"other"', null, 1000);

      const prefixed = await repo.pluginStorage.kvList('plugin.a', { prefix: 'p%1/', limit: DEFAULT_LIMIT }, 2000);
      expect(prefixed.items.map(entry => entry.key)).toEqual(['p%1/a', 'p%1/b', 'p%1/c']);
      expect(prefixed.nextCursor).toBeNull();

      const page1 = await repo.pluginStorage.kvList('plugin.a', { prefix: 'p%1/', limit: 2 }, 2000);
      expect(page1.items.map(entry => entry.key)).toEqual(['p%1/a', 'p%1/b']);
      expect(page1.nextCursor).toBe('p%1/b');

      const page2 = await repo.pluginStorage.kvList('plugin.a', { prefix: 'p%1/', cursor: page1.nextCursor!, limit: 2 }, 2000);
      expect(page2.items.map(entry => entry.key)).toEqual(['p%1/c']);
      expect(page2.nextCursor).toBeNull();

      const exactPage = await repo.pluginStorage.kvList('plugin.a', { prefix: 'p%1/', limit: 3 }, 2000);
      expect(exactPage.items.map(entry => entry.key)).toEqual(['p%1/a', 'p%1/b', 'p%1/c']);
      expect(exactPage.nextCursor).toBeNull();

      expect((await repo.pluginStorage.kvList('plugin.a', { prefix: 'p%1/', cursor: 'A', limit: DEFAULT_LIMIT }, 2000)).items.map(e => e.key)).toEqual([
        'p%1/a', 'p%1/b', 'p%1/c',
      ]);
      await repo.pluginStorage.kvSet('plugin.a', 'p%1/', '"exact-prefix"', null, 1000);
      expect((await repo.pluginStorage.kvList('plugin.a', { prefix: 'p%1/', cursor: 'p%1/', limit: DEFAULT_LIMIT }, 2000)).items.map(e => e.key)).toEqual([
        'p%1/a', 'p%1/b', 'p%1/c',
      ]);
      expect(await repo.pluginStorage.kvList('plugin.a', { prefix: 'p%1/', cursor: 'pX1/c', limit: DEFAULT_LIMIT }, 2000)).toEqual({
        items: [],
        nextCursor: null,
      });

      const allKeys: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await repo.pluginStorage.kvList(
          'plugin.a',
          cursor !== undefined ? { cursor, limit: 2 } : { limit: 2 },
          2000,
        );
        allKeys.push(...page.items.map(entry => entry.key));
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(allKeys).toEqual(['P%1/upper', 'p%1/', 'p%1/a', 'p%1/b', 'p%1/c', 'pX1/c']);

      // Unicode scalar boundaries: U+D7FF -> U+E000 jump, U+FFFF -> U+10000,
      // supplementary plane (emoji), trailing U+10FFFF carry, all-U+10FFFF,
      // and UTF-8 cursor ordering where U+FFFF < U+10000.
      const boundaryKeys = [
        'a\uD7FF/1',
        'a\uE000/1',
        'a\uFFFF/1',
        'a\u{10000}/1',
        'a\u{10FFFF}/1',
        'b/1',
        '🚀/1',
        '🚁/1',
        '\u{10FFFF}/1',
      ];
      for (const key of boundaryKeys) {
        await repo.pluginStorage.kvSet('plugin.unicode', key, '1', null, 1000);
      }
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: 'a\uD7FF', limit: DEFAULT_LIMIT }, 1000)).items.map(e => e.key)).toEqual(['a\uD7FF/1']);
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: 'a\uFFFF', limit: DEFAULT_LIMIT }, 1000)).items.map(e => e.key)).toEqual(['a\uFFFF/1']);
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: 'a\u{10FFFF}', limit: DEFAULT_LIMIT }, 1000)).items.map(e => e.key)).toEqual(['a\u{10FFFF}/1']);
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: '🚀', limit: DEFAULT_LIMIT }, 1000)).items.map(e => e.key)).toEqual(['🚀/1']);
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: '\u{10FFFF}', limit: DEFAULT_LIMIT }, 1000)).items.map(e => e.key)).toEqual(['\u{10FFFF}/1']);
      expect(
        (await repo.pluginStorage.kvList('plugin.unicode', { prefix: 'a\u{10000}', cursor: 'a\uFFFF/1', limit: DEFAULT_LIMIT }, 1000)).items.map(e => e.key),
      ).toEqual(['a\u{10000}/1']);
      expect(
        (await repo.pluginStorage.kvList('plugin.unicode', { prefix: 'a\uFFFF', cursor: 'a\u{10000}/1', limit: DEFAULT_LIMIT }, 1000)).items,
      ).toEqual([]);
    });

    test('kvDeleteExpired deletes expired rows up to limit while keeping live and permanent rows', async () => {
      const repo = await createRepo();

      await repo.pluginStorage.kvSet('plugin.a', 'e1', '1', 1000, 100);
      await repo.pluginStorage.kvSet('plugin.b', 'e2', '2', 1500, 100);
      await repo.pluginStorage.kvSet('plugin.a', 'live', '3', 3000, 100);
      await repo.pluginStorage.kvSet('plugin.a', 'perm', '4', null, 100);

      expect(await repo.pluginStorage.kvDeleteExpired(2000, 1)).toBe(1);
      expect(await repo.pluginStorage.kvDeleteExpired(2000, 10)).toBe(1);
      expect(await repo.pluginStorage.kvDeleteExpired(2000, 10)).toBe(0);

      expect(await repo.pluginStorage.kvGet('plugin.a', 'e1', 0)).toBeNull();
      expect(await repo.pluginStorage.kvGet('plugin.b', 'e2', 0)).toBeNull();
      expect(await repo.pluginStorage.kvGet('plugin.a', 'live', 2000)).not.toBeNull();
      expect(await repo.pluginStorage.kvGet('plugin.a', 'perm', 2000)).not.toBeNull();
    });

    test('file metadata CRUD, prefix/cursor/limit listing, fileDelete, fileDeleteExpired, and deleteAllForPlugin isolate plugins cleanly', async () => {
      const repo = await createRepo();

      expect(await repo.pluginStorage.fileGet('plugin.a', 'missing', 1000)).toBeNull();
      expect(await repo.pluginStorage.fileDelete('plugin.a', 'missing', 1000)).toEqual({
        deleted: false,
        storageKey: null,
      });

      await repo.pluginStorage.filePut('plugin.a', {
        key: 'dir_1/b.bin',
        storageKey: 'plugins-data/plugin.a/hash-b',
        contentType: 'application/octet-stream',
        sizeBytes: 12,
        expiresAt: 5000,
        updatedAt: 1000,
      });
      await repo.pluginStorage.filePut('plugin.a', {
        key: 'dir_1/a.txt',
        storageKey: 'plugins-data/plugin.a/hash-a',
        contentType: 'text/plain; charset=utf-8',
        sizeBytes: 5,
        expiresAt: null,
        updatedAt: 1000,
      });
      await repo.pluginStorage.filePut('plugin.a', {
        key: 'dirX1/other.txt',
        storageKey: 'plugins-data/plugin.a/hash-other',
        contentType: 'text/plain; charset=utf-8',
        sizeBytes: 3,
        expiresAt: 1500,
        updatedAt: 1000,
      });
      await repo.pluginStorage.filePut('plugin.b', {
        key: 'dir_1/a.txt',
        storageKey: 'plugins-data/plugin.b/hash-a',
        contentType: 'text/plain; charset=utf-8',
        sizeBytes: 9,
        expiresAt: 1500,
        updatedAt: 1000,
      });

      expect(await repo.pluginStorage.fileGet('plugin.a', 'dir_1/b.bin', 4999)).toEqual({
        key: 'dir_1/b.bin',
        storageKey: 'plugins-data/plugin.a/hash-b',
        contentType: 'application/octet-stream',
        sizeBytes: 12,
        expiresAt: 5000,
        updatedAt: 1000,
      });
      expect(await repo.pluginStorage.fileGet('plugin.a', 'dir_1/b.bin', 5000)).toBeNull();

      const fileAll = await repo.pluginStorage.fileList('plugin.a', { prefix: 'dir_1/', limit: DEFAULT_LIMIT }, 2000);
      expect(fileAll.items.map(f => f.key)).toEqual(['dir_1/a.txt', 'dir_1/b.bin']);
      expect(fileAll.nextCursor).toBeNull();

      const filePage1 = await repo.pluginStorage.fileList('plugin.a', { prefix: 'dir_1/', limit: 1 }, 2000);
      expect(filePage1.items.map(f => f.key)).toEqual(['dir_1/a.txt']);
      expect(filePage1.nextCursor).toBe('dir_1/a.txt');

      const filePage2 = await repo.pluginStorage.fileList(
        'plugin.a',
        { prefix: 'dir_1/', cursor: filePage1.nextCursor!, limit: 1 },
        2000,
      );
      expect(filePage2.items.map(f => f.key)).toEqual(['dir_1/b.bin']);
      expect(filePage2.nextCursor).toBeNull();

      await repo.pluginStorage.filePut('plugin.a', {
        key: 'live-del.txt',
        storageKey: 'plugins-data/plugin.a/hash-live-del',
        contentType: 'text/plain; charset=utf-8',
        sizeBytes: 2,
        expiresAt: 5000,
        updatedAt: 1000,
      });
      expect(await repo.pluginStorage.fileDelete('plugin.a', 'live-del.txt', 2000)).toEqual({
        deleted: true,
        storageKey: 'plugins-data/plugin.a/hash-live-del',
      });

      expect(await repo.pluginStorage.fileDelete('plugin.a', 'dirX1/other.txt', 2000)).toEqual({
        deleted: false,
        storageKey: 'plugins-data/plugin.a/hash-other',
      });
      expect(await repo.pluginStorage.fileGet('plugin.a', 'dirX1/other.txt', 0)).toBeNull();

      await repo.pluginStorage.filePut('plugin.b', {
        key: 'expired-2',
        storageKey: 'plugins-data/plugin.b/hash-exp2',
        contentType: 'application/octet-stream',
        sizeBytes: 1,
        expiresAt: 1800,
        updatedAt: 1000,
      });
      const firstBatch = await repo.pluginStorage.fileDeleteExpired(2000, 1);
      expect(firstBatch).toEqual(['plugins-data/plugin.b/hash-a']);
      const secondBatch = await repo.pluginStorage.fileDeleteExpired(2000, 10);
      expect(secondBatch).toEqual(['plugins-data/plugin.b/hash-exp2']);
      expect(await repo.pluginStorage.fileDeleteExpired(2000, 10)).toEqual([]);

      await repo.pluginStorage.kvSet('plugin.a', 'k1', '1', null, 1000);
      await repo.pluginStorage.kvSet('plugin.b', 'k1', '2', null, 1000);
      await repo.pluginStorage.filePut('plugin.b', {
        key: 'keep.bin',
        storageKey: 'plugins-data/plugin.b/hash-keep',
        contentType: 'application/octet-stream',
        sizeBytes: 2,
        expiresAt: null,
        updatedAt: 1000,
      });

      const deletedKeys = await repo.pluginStorage.deleteAllForPlugin('plugin.a');
      expect(deletedKeys.toSorted()).toEqual([
        'plugins-data/plugin.a/hash-a',
        'plugins-data/plugin.a/hash-b',
      ]);
      expect(await repo.pluginStorage.kvList('plugin.a', { limit: DEFAULT_LIMIT }, 0)).toEqual({ items: [], nextCursor: null });
      expect(await repo.pluginStorage.fileList('plugin.a', { limit: DEFAULT_LIMIT }, 0)).toEqual({ items: [], nextCursor: null });
      expect(await repo.pluginStorage.kvGet('plugin.b', 'k1', 1000)).not.toBeNull();
      expect(await repo.pluginStorage.fileGet('plugin.b', 'keep.bin', 1000)).not.toBeNull();

      // Overwriting with a new storageKey retires the replaced key into spilled_files,
      // while rewriting with the same storageKey does not retire the live blob.
      await repo.pluginStorage.filePut('plugin.b', {
        key: 'keep.bin',
        storageKey: 'plugins-data/plugin.b/hash-keep-v2',
        contentType: 'application/octet-stream',
        sizeBytes: 4,
        expiresAt: null,
        updatedAt: 1100,
      });
      await repo.pluginStorage.filePut('plugin.b', {
        key: 'keep.bin',
        storageKey: 'plugins-data/plugin.b/hash-keep-v2',
        contentType: 'application/octet-stream',
        sizeBytes: 5,
        expiresAt: null,
        updatedAt: 1200,
      });
      const claimed = await repo.spilledFiles.claimCollectible('claim-plugin-files', 2000, 0, 50);
      expect(claimed).toEqual([
        'plugins-data/plugin.a/hash-a',
        'plugins-data/plugin.a/hash-b',
        'plugins-data/plugin.a/hash-live-del',
        'plugins-data/plugin.a/hash-other',
        'plugins-data/plugin.b/hash-a',
        'plugins-data/plugin.b/hash-exp2',
        'plugins-data/plugin.b/hash-keep',
      ]);
    });
  });
};

runSharedContract('sql', async () => new SqlRepo(await createSqliteTestDb()));
runSharedContract('memory', () => Promise.resolve(new InMemoryRepo()));

test('migration 0129 enforces CHECK constraints on plugin_kv and plugin_files', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);

  await expect(repo.pluginStorage.kvSet('', 'k', '1', null, 1000)).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.pluginStorage.kvSet('plugin.a', '', '1', null, 1000)).rejects.toThrow(/CHECK constraint failed/i);
  await expect(
    repo.pluginStorage.filePut('plugin.a', {
      key: 'f',
      storageKey: '',
      contentType: 'text/plain',
      sizeBytes: 0,
      expiresAt: null,
      updatedAt: 1000,
    }),
  ).rejects.toThrow(/CHECK constraint failed/i);
  await expect(
    repo.pluginStorage.filePut('plugin.a', {
      key: 'f',
      storageKey: 'plugins-data/plugin.a/h',
      contentType: '',
      sizeBytes: 0,
      expiresAt: null,
      updatedAt: 1000,
    }),
  ).rejects.toThrow(/CHECK constraint failed/i);
  await expect(
    repo.pluginStorage.filePut('plugin.a', {
      key: 'f',
      storageKey: 'plugins-data/plugin.a/h',
      contentType: 'text/plain',
      sizeBytes: -1,
      expiresAt: null,
      updatedAt: 1000,
    }),
  ).rejects.toThrow(/CHECK constraint failed/i);
});

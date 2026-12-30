import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Repo } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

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

    test('kvCompareAndSet requires matching live version and rejects missing, stale, or expired rows', async () => {
      const repo = await createRepo();

      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'cfg', 1, '"x"', null, 1000)).toEqual({
        ok: false,
      });

      const v1 = await repo.pluginStorage.kvSet('plugin.a', 'cfg', '"v1"', 3000, 1000);
      expect(v1).toBe(1);

      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'cfg', 2, '"wrong"', null, 1500)).toEqual({
        ok: false,
      });

      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'cfg', 1, '"v2"', 4000, 1500)).toEqual({
        ok: true,
        version: 2,
      });
      expect(await repo.pluginStorage.kvGet('plugin.a', 'cfg', 1500)).toEqual({
        key: 'cfg',
        valueJson: '"v2"',
        version: 2,
        expiresAt: 4000,
        updatedAt: 1500,
      });

      expect(await repo.pluginStorage.kvCompareAndSet('plugin.a', 'cfg', 2, '"v3"', null, 4000)).toEqual({
        ok: false,
      });
    });

    test('kvIncrement atomically increments numbers, preserves or updates TTL, resets expired rows, and rejects non-numbers or overflow', async () => {
      const repo = await createRepo();

      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'counter', 5, 5000, 1000)).toBe(5);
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

      expect(await repo.pluginStorage.kvIncrement('plugin.a', 'counter', -3.5, 9000, 3000)).toBe(0);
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

      await repo.pluginStorage.kvSet('plugin.a', 'bool-val', 'true', null, 1000);
      await expect(repo.pluginStorage.kvIncrement('plugin.a', 'bool-val', 1, null, 1100)).rejects.toThrow(TypeError);
      expect(await repo.pluginStorage.kvGet('plugin.a', 'bool-val', 1100)).toMatchObject({
        valueJson: 'true',
        version: 1,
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

    test('kvList isolates plugins, treats prefix wildcards literally and case-sensitively, orders by UTF-8 key, and enforces limit', async () => {
      const repo = await createRepo();

      await repo.pluginStorage.kvSet('plugin.a', 'p%1/b', '"b"', null, 1000);
      await repo.pluginStorage.kvSet('plugin.a', 'p%1/a', '"a"', 5000, 1000);
      await repo.pluginStorage.kvSet('plugin.a', 'p%1/expired', '"x"', 2000, 1000);
      await repo.pluginStorage.kvSet('plugin.a', 'pX1/c', '"c"', null, 1000);
      await repo.pluginStorage.kvSet('plugin.a', 'P%1/upper', '"u"', null, 1000);
      await repo.pluginStorage.kvSet('plugin.b', 'p%1/other', '"other"', null, 1000);

      const prefixed = await repo.pluginStorage.kvList('plugin.a', { prefix: 'p%1/' }, 2000);
      expect(prefixed.map(entry => entry.key)).toEqual(['p%1/a', 'p%1/b']);

      const limited = await repo.pluginStorage.kvList('plugin.a', { prefix: 'p%1/', limit: 1 }, 2000);
      expect(limited.map(entry => entry.key)).toEqual(['p%1/a']);

      const all = await repo.pluginStorage.kvList('plugin.a', {}, 2000);
      expect(all.map(entry => entry.key)).toEqual(['P%1/upper', 'p%1/a', 'p%1/b', 'pX1/c']);

      // Unicode scalar boundaries: U+D7FF -> U+E000 jump, U+FFFF -> U+10000,
      // supplementary plane (emoji), trailing U+10FFFF carry, and all-U+10FFFF.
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
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: 'a\uD7FF' }, 1000)).map(e => e.key)).toEqual(['a\uD7FF/1']);
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: 'a\uFFFF' }, 1000)).map(e => e.key)).toEqual(['a\uFFFF/1']);
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: 'a\u{10FFFF}' }, 1000)).map(e => e.key)).toEqual(['a\u{10FFFF}/1']);
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: '🚀' }, 1000)).map(e => e.key)).toEqual(['🚀/1']);
      expect((await repo.pluginStorage.kvList('plugin.unicode', { prefix: '\u{10FFFF}' }, 1000)).map(e => e.key)).toEqual(['\u{10FFFF}/1']);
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

    test('file metadata CRUD, prefix/limit listing, fileDelete, fileDeleteExpired, and deleteAllForPlugin isolate plugins cleanly', async () => {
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

      expect((await repo.pluginStorage.fileList('plugin.a', { prefix: 'dir_1/' }, 2000)).map(f => f.key)).toEqual([
        'dir_1/a.txt',
        'dir_1/b.bin',
      ]);
      expect((await repo.pluginStorage.fileList('plugin.a', { prefix: 'dir_1/', limit: 1 }, 2000)).map(f => f.key)).toEqual([
        'dir_1/a.txt',
      ]);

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
      expect(await repo.pluginStorage.kvList('plugin.a', {}, 0)).toEqual([]);
      expect(await repo.pluginStorage.fileList('plugin.a', {}, 0)).toEqual([]);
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

test('migration 0129 enforces CHECK constraints and creates partial expires_at indexes', async () => {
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

  const indexes = await db.prepare(
    `SELECT name, sql FROM sqlite_master
     WHERE type = 'index' AND name IN ('idx_plugin_kv_expires_at', 'idx_plugin_files_expires_at')
     ORDER BY name`,
  ).all<{ name: string; sql: string }>();
  expect(indexes.results.map(row => row.name)).toEqual([
    'idx_plugin_files_expires_at',
    'idx_plugin_kv_expires_at',
  ]);
  for (const row of indexes.results) {
    expect(row.sql).toContain('WHERE expires_at IS NOT NULL');
  }
});

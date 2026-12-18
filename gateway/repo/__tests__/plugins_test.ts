import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Repo, StoredPluginRecord } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

const samplePlugin = (overrides: Partial<StoredPluginRecord> = {}): StoredPluginRecord => ({
  id: 'acme.plugin',
  name: 'Acme Plugin',
  version: '1.0.0',
  sha256: 'deadbeef01',
  archiveKey: 'plugins/acme.plugin/deadbeef01.flwplg',
  manifestJson: '{"schemaVersion":1,"id":"acme.plugin"}',
  enabled: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const runSharedContract = (label: string, createRepo: () => Promise<Repo>) => {
  describe(`PluginsRepo (${label})`, () => {
    test('upserts, lists in creation order, preserves createdAt on upgrade, toggles enabled, and deletes', async () => {
      const repo = await createRepo();

      expect(await repo.plugins.list()).toEqual([]);
      expect(await repo.plugins.getById('missing')).toBeNull();
      expect(await repo.plugins.setEnabled('missing', false, '2026-12-02T00:00:00.000Z')).toBe(false);
      expect(await repo.plugins.deleteById('missing')).toBe(false);

      const second = samplePlugin({
        id: 'zeta.plugin',
        name: 'Zeta',
        createdAt: '2026-12-01T02:00:00.000Z',
        updatedAt: '2026-12-01T02:00:00.000Z',
      });
      const first = samplePlugin({
        id: 'alpha.plugin',
        name: 'Alpha',
        createdAt: '2026-12-01T01:00:00.000Z',
        updatedAt: '2026-12-01T01:00:00.000Z',
      });

      await repo.plugins.upsert(second);
      await repo.plugins.upsert(first);
      expect((await repo.plugins.list()).map(p => p.id)).toEqual(['alpha.plugin', 'zeta.plugin']);
      expect(await repo.plugins.getById('alpha.plugin')).toEqual(first);

      // Re-uploading the same id replaces metadata/archive while preserving original createdAt.
      await repo.plugins.upsert({
        ...first,
        name: 'Alpha v2',
        version: '2.0.0',
        sha256: 'cafebabe02',
        archiveKey: 'plugins/alpha.plugin/cafebabe02.flwplg',
        enabled: false,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
      });
      expect(await repo.plugins.getById('alpha.plugin')).toEqual({
        ...first,
        name: 'Alpha v2',
        version: '2.0.0',
        sha256: 'cafebabe02',
        archiveKey: 'plugins/alpha.plugin/cafebabe02.flwplg',
        enabled: false,
        createdAt: first.createdAt,
        updatedAt: '2026-12-05T00:00:00.000Z',
      });

      expect(await repo.plugins.setEnabled('alpha.plugin', true, '2026-12-06T00:00:00.000Z')).toBe(true);
      expect(await repo.plugins.getById('alpha.plugin')).toMatchObject({
        enabled: true,
        updatedAt: '2026-12-06T00:00:00.000Z',
      });

      expect(await repo.plugins.deleteById('alpha.plugin')).toBe(true);
      expect(await repo.plugins.getById('alpha.plugin')).toBeNull();
      expect((await repo.plugins.list()).map(p => p.id)).toEqual(['zeta.plugin']);
    });
  });
};

runSharedContract('sql', async () => new SqlRepo(await createSqliteTestDb()));
runSharedContract('memory', () => Promise.resolve(new InMemoryRepo()));

test('migration 0117 enforces non-empty CHECK constraints on plugins columns', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  await expect(repo.plugins.upsert(samplePlugin({ id: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.upsert(samplePlugin({ name: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.upsert(samplePlugin({ version: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.upsert(samplePlugin({ sha256: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.upsert(samplePlugin({ archiveKey: '' }))).rejects.toThrow(/CHECK constraint failed/i);
});

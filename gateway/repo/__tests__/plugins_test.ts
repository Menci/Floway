import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Repo, StoredPluginRecord, StoredPluginServerStatus } from '../src/types.ts';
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
  serverStatus: null,
  serverDiagnosticsJson: null,
  serverCompatFingerprint: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const runSharedContract = (label: string, createRepo: () => Promise<Repo>) => {
  describe(`PluginsRepo (${label})`, () => {
    test('insert inserts fresh rows and rejects duplicate ids without overwriting', async () => {
      const repo = await createRepo();

      const original = samplePlugin({
        id: 'alpha.plugin',
        serverStatus: 'active',
        serverDiagnosticsJson: '[]',
        serverCompatFingerprint: 'fp-v1',
      });
      expect(await repo.plugins.insert(original)).toBe(true);
      expect(await repo.plugins.getById('alpha.plugin')).toEqual(original);

      const conflicting = samplePlugin({
        id: 'alpha.plugin',
        name: 'Conflicting Alpha',
        version: '9.9.9',
        sha256: 'cafebabe99',
        serverStatus: 'failed',
      });
      expect(await repo.plugins.insert(conflicting)).toBe(false);
      expect(await repo.plugins.getById('alpha.plugin')).toEqual(original);
    });

    test('update returns false for missing ids and preserves createdAt on existing rows', async () => {
      const repo = await createRepo();

      const missing = samplePlugin({ id: 'missing.plugin' });
      expect(await repo.plugins.update(missing)).toBe(false);
      expect(await repo.plugins.getById('missing.plugin')).toBeNull();

      const original = samplePlugin({
        id: 'alpha.plugin',
        createdAt: '2026-12-01T01:00:00.000Z',
        updatedAt: '2026-12-01T01:00:00.000Z',
      });
      await repo.plugins.insert(original);

      const next: StoredPluginRecord = {
        ...original,
        name: 'Alpha Updated',
        version: '2.0.0',
        sha256: 'cafebabe02',
        archiveKey: 'plugins/alpha.plugin/cafebabe02.flwplg',
        manifestJson: '{"schemaVersion":1,"id":"alpha.plugin","version":"2.0.0"}',
        enabled: false,
        serverStatus: 'incompatible',
        serverDiagnosticsJson: '[{"code":"compat"}]',
        serverCompatFingerprint: 'fp-v2',
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
      };
      expect(await repo.plugins.update(next)).toBe(true);
      expect(await repo.plugins.getById('alpha.plugin')).toEqual({
        ...next,
        createdAt: original.createdAt,
      });
    });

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
        serverStatus: 'active',
        serverDiagnosticsJson: '[]',
        serverCompatFingerprint: 'fp-v1',
        createdAt: '2026-12-01T01:00:00.000Z',
        updatedAt: '2026-12-01T01:00:00.000Z',
      });

      await repo.plugins.upsert(second);
      await repo.plugins.upsert(first);
      expect((await repo.plugins.list()).map(p => p.id)).toEqual(['alpha.plugin', 'zeta.plugin']);
      expect(await repo.plugins.getById('alpha.plugin')).toEqual(first);

      await repo.plugins.upsert({
        ...first,
        name: 'Alpha v2',
        version: '2.0.0',
        sha256: 'cafebabe02',
        archiveKey: 'plugins/alpha.plugin/cafebabe02.flwplg',
        enabled: false,
        serverStatus: 'failed',
        serverDiagnosticsJson: '[{"message":"boom"}]',
        serverCompatFingerprint: 'fp-v2',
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
        serverStatus: 'failed',
        serverDiagnosticsJson: '[{"message":"boom"}]',
        serverCompatFingerprint: 'fp-v2',
        createdAt: first.createdAt,
        updatedAt: '2026-12-05T00:00:00.000Z',
      });

      expect(await repo.plugins.setEnabled('alpha.plugin', true, '2026-12-06T00:00:00.000Z')).toBe(true);
      expect(await repo.plugins.getById('alpha.plugin')).toMatchObject({
        enabled: true,
        updatedAt: '2026-12-06T00:00:00.000Z',
      });

      expect(await repo.plugins.deleteById('alpha.plugin')).toBe(true);
      expect(await repo.plugins.deleteById('alpha.plugin')).toBe(false);
      expect(await repo.plugins.getById('alpha.plugin')).toBeNull();
      expect((await repo.plugins.list()).map(p => p.id)).toEqual(['zeta.plugin']);
    });

    test('updateServerEvaluation updates only when id and sha256 both match', async () => {
      const repo = await createRepo();

      expect(await repo.plugins.updateServerEvaluation('missing.plugin', 'deadbeef01', {
        serverStatus: 'active',
        serverDiagnosticsJson: '[]',
        serverCompatFingerprint: 'fp-1',
      })).toBe(false);

      const plugin = samplePlugin({ id: 'eval.plugin', sha256: 'hash-v1' });
      await repo.plugins.insert(plugin);

      expect(await repo.plugins.updateServerEvaluation('eval.plugin', 'hash-other', {
        serverStatus: 'failed',
        serverDiagnosticsJson: '[{"message":"stale"}]',
        serverCompatFingerprint: 'fp-stale',
      })).toBe(false);
      expect(await repo.plugins.getById('eval.plugin')).toEqual(plugin);

      expect(await repo.plugins.updateServerEvaluation('eval.plugin', 'hash-v1', {
        serverStatus: 'not-provided',
        serverDiagnosticsJson: '[]',
        serverCompatFingerprint: 'fp-1',
      })).toBe(true);
      expect(await repo.plugins.getById('eval.plugin')).toEqual({
        ...plugin,
        serverStatus: 'not-provided',
        serverDiagnosticsJson: '[]',
        serverCompatFingerprint: 'fp-1',
      });

      expect(await repo.plugins.updateServerEvaluation('eval.plugin', 'hash-v1', {
        serverStatus: null,
        serverDiagnosticsJson: null,
        serverCompatFingerprint: null,
      })).toBe(true);
      expect(await repo.plugins.getById('eval.plugin')).toEqual(plugin);
    });
  });
};

runSharedContract('sql', async () => new SqlRepo(await createSqliteTestDb()));
runSharedContract('memory', () => Promise.resolve(new InMemoryRepo()));

test('migration 0117 enforces CHECK constraints on plugins columns', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  await expect(repo.plugins.upsert(samplePlugin({ id: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.upsert(samplePlugin({ name: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.upsert(samplePlugin({ version: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.upsert(samplePlugin({ sha256: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.upsert(samplePlugin({ archiveKey: '' }))).rejects.toThrow(/CHECK constraint failed/i);

  const invalidStatus = 'unknown' as StoredPluginServerStatus;
  await expect(repo.plugins.upsert(samplePlugin({ serverStatus: invalidStatus }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.insert(samplePlugin({ serverStatus: invalidStatus }))).rejects.toThrow(/CHECK constraint failed/i);

  const plugin = samplePlugin({ id: 'status.plugin' });
  expect(await repo.plugins.insert(plugin)).toBe(true);
  await expect(repo.plugins.update({ ...plugin, serverStatus: invalidStatus })).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.updateServerEvaluation(plugin.id, plugin.sha256, {
    serverStatus: invalidStatus,
    serverDiagnosticsJson: null,
    serverCompatFingerprint: null,
  })).rejects.toThrow(/CHECK constraint failed/i);

  for (const status of ['active', 'incompatible', 'failed', 'not-provided', null] as const) {
    expect(await repo.plugins.updateServerEvaluation(plugin.id, plugin.sha256, {
      serverStatus: status,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
    })).toBe(true);
    expect((await repo.plugins.getById(plugin.id))?.serverStatus).toBe(status);
  }
});

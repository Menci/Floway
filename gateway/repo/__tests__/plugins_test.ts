import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Repo, StoredPluginRecord, StoredPluginServerStatus } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import {
  createSqlJsDatabase,
  createSqliteTestDb,
  migrationSqlByFilename,
  wrapSqlJsDatabase,
} from './test-sqlite.ts';

const samplePlugin = (overrides: Partial<StoredPluginRecord> = {}): StoredPluginRecord => ({
  id: 'acme.plugin',
  name: 'Acme Plugin',
  version: '1.0.0',
  sha256: 'deadbeef01',
  archiveKey: 'plugins/acme.plugin/deadbeef01.flwplg',
  manifestJson: '{"schemaVersion":1,"id":"acme.plugin"}',
  enabled: true,
  archiveIncompatible: false,
  archiveDiagnosticsJson: null,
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

    test('lists in creation order, updates, toggles enabled, and deletes', async () => {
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

      await repo.plugins.insert(second);
      await repo.plugins.insert(first);
      expect((await repo.plugins.list()).map(p => p.id)).toEqual(['alpha.plugin', 'zeta.plugin']);
      expect(await repo.plugins.getById('alpha.plugin')).toEqual(first);

      expect(await repo.plugins.update({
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
      })).toBe(true);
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

    test('updateEvaluation updates only when id and sha256 both match', async () => {
      const repo = await createRepo();

      expect(await repo.plugins.updateEvaluation('missing.plugin', 'deadbeef01', {
        archiveIncompatible: false,
        archiveDiagnosticsJson: null,
        serverStatus: 'active',
        serverDiagnosticsJson: '[]',
        serverCompatFingerprint: 'fp-1',
      })).toBe(false);

      const plugin = samplePlugin({ id: 'eval.plugin', sha256: 'hash-v1' });
      await repo.plugins.insert(plugin);

      expect(await repo.plugins.updateEvaluation('eval.plugin', 'hash-other', {
        archiveIncompatible: false,
        archiveDiagnosticsJson: null,
        serverStatus: 'failed',
        serverDiagnosticsJson: '[{"message":"stale"}]',
        serverCompatFingerprint: 'fp-stale',
      })).toBe(false);
      expect(await repo.plugins.getById('eval.plugin')).toEqual(plugin);

      expect(await repo.plugins.updateEvaluation('eval.plugin', 'hash-v1', {
        archiveIncompatible: true,
        archiveDiagnosticsJson: '[{"code":"DISALLOWED_IMPORT"}]',
        serverStatus: 'not-provided',
        serverDiagnosticsJson: '[]',
        serverCompatFingerprint: 'fp-1',
      })).toBe(true);
      expect(await repo.plugins.getById('eval.plugin')).toEqual({
        ...plugin,
        archiveIncompatible: true,
        archiveDiagnosticsJson: '[{"code":"DISALLOWED_IMPORT"}]',
        serverStatus: 'not-provided',
        serverDiagnosticsJson: '[]',
        serverCompatFingerprint: 'fp-1',
      });

      expect(await repo.plugins.updateEvaluation('eval.plugin', 'hash-v1', {
        archiveIncompatible: false,
        archiveDiagnosticsJson: null,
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
  await expect(repo.plugins.insert(samplePlugin({ id: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.insert(samplePlugin({ name: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.insert(samplePlugin({ version: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.insert(samplePlugin({ sha256: '' }))).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.plugins.insert(samplePlugin({ archiveKey: '' }))).rejects.toThrow(/CHECK constraint failed/i);

  const invalidStatus = 'unknown' as StoredPluginServerStatus;
  await expect(repo.plugins.insert(samplePlugin({ serverStatus: invalidStatus }))).rejects.toThrow(/CHECK constraint failed/i);
});

test('migration 0118 converts legacy archive-incompatible sentinel rows without touching fingerprinted server rows', async () => {
  const rawDb = await createSqlJsDatabase();
  const splitIdx = migrationSqlByFilename.findIndex(([name]) => name === '0118_plugin_archive_audit.sql');
  expect(splitIdx).toBeGreaterThan(0);

  for (const [, sql] of migrationSqlByFilename.slice(0, splitIdx)) {
    rawDb.run(sql);
  }

  rawDb.run(
    `INSERT INTO plugins (id, name, version, sha256, archive_key, manifest_json, enabled, server_status, server_diagnostics_json, server_compat_fingerprint, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'legacy.archive-bad',
      'Legacy Archive Bad',
      '1.0.0',
      'sha-archive-bad',
      'plugins/legacy.archive-bad/sha-archive-bad.flwplg',
      '{"schemaVersion":1,"id":"legacy.archive-bad"}',
      1,
      'incompatible',
      '[{"side":"web","severity":"error","code":"DISALLOWED_IMPORT","message":"blocked"}]',
      null,
      '2026-12-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
    ],
  );
  rawDb.run(
    `INSERT INTO plugins (id, name, version, sha256, archive_key, manifest_json, enabled, server_status, server_diagnostics_json, server_compat_fingerprint, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'legacy.server-bad',
      'Legacy Server Bad',
      '1.0.0',
      'sha-server-bad',
      'plugins/legacy.server-bad/sha-server-bad.flwplg',
      '{"schemaVersion":1,"id":"legacy.server-bad"}',
      1,
      'incompatible',
      '[{"side":"server","severity":"error","code":"MISSING_HOST_SYMBOL","message":"missing"}]',
      'fp-v1',
      '2026-12-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
    ],
  );

  for (const [, sql] of migrationSqlByFilename.slice(splitIdx)) {
    rawDb.run(sql);
  }

  const repo = new SqlRepo(wrapSqlJsDatabase(rawDb));
  const archiveBad = await repo.plugins.getById('legacy.archive-bad');
  expect(archiveBad).toMatchObject({
    archiveIncompatible: true,
    archiveDiagnosticsJson: '[{"side":"web","severity":"error","code":"DISALLOWED_IMPORT","message":"blocked"}]',
    serverStatus: null,
    serverDiagnosticsJson: null,
    serverCompatFingerprint: null,
  });

  const serverBad = await repo.plugins.getById('legacy.server-bad');
  expect(serverBad).toMatchObject({
    archiveIncompatible: false,
    archiveDiagnosticsJson: null,
    serverStatus: 'incompatible',
    serverDiagnosticsJson: '[{"side":"server","severity":"error","code":"MISSING_HOST_SYMBOL","message":"missing"}]',
    serverCompatFingerprint: 'fp-v1',
  });
});

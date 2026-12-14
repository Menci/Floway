import { test } from 'vitest';

import { createSqlJsDatabase, createSqliteTestDb, migrationSqlByFilename } from './test-sqlite.ts';
import { assertEquals } from '@floway-dev/test-utils';

// Migration filenames must start with a unique NNNN_ prefix so lexical order
// agrees with `wrangler d1 migrations apply`. These collisions predate the
// guard and are already applied in production, so renaming them would create
// new migration identities rather than repairing the old ones.
const KNOWN_DUPLICATE_PREFIXES: ReadonlySet<string> = new Set(['0011', '0025']);

test('every migration file has a unique numeric prefix', () => {
  const byPrefix = new Map<string, string[]>();
  for (const [filename] of migrationSqlByFilename) {
    const match = /^(\d{4})_/.exec(filename);
    assertEquals(match !== null, true, `migration filename must start with NNNN_: ${filename}`);
    const prefix = match![1];
    const bucket = byPrefix.get(prefix) ?? [];
    bucket.push(filename);
    byPrefix.set(prefix, bucket);
  }
  const collisions = [...byPrefix.entries()]
    .filter(([prefix, bucket]) => bucket.length > 1 && !KNOWN_DUPLICATE_PREFIXES.has(prefix))
    .map(([, bucket]) => bucket);
  assertEquals(collisions, [], `duplicate migration numbers: ${JSON.stringify(collisions)}`);
});

test('migration 0114 drops responses_upstream_links and its response-id index while preserving snapshot and prefix-state tables', async () => {
  const db = await createSqliteTestDb();
  const dropped = await db.prepare(
    `SELECT type, name FROM sqlite_master
     WHERE name IN ('responses_upstream_links', 'idx_upstream_responses_state_response')`,
  ).all<{ type: string; name: string }>();
  assertEquals(dropped.results, []);

  const kept = await db.prepare(
    `SELECT name FROM sqlite_master
     WHERE type = 'table' AND name IN ('responses_snapshots', 'upstream_responses_state')
     ORDER BY name`,
  ).all<{ name: string }>();
  assertEquals(kept.results.map(row => row.name), ['responses_snapshots', 'upstream_responses_state']);
});

test('migration 0115 renames legacy *.Audit access permissions while preserving other permissions and boolean values', async () => {
  const db = await createSqlJsDatabase();
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === '0115_rename_access_permissions.sql') break;
    db.run(sql);
  }
  db.run(
    `INSERT INTO access_records (principal_type, principal_id, scope_json, scope_key, sort_order, values_json, created_at, updated_at)
     VALUES
       ('user', 2, '{"kind":"upstreams"}', 'upstreams', 0, '{"Model.Use":true,"Upstream.Audit":true,"Upstream.Edit":"models"}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
       ('group', 3, '{"kind":"users"}', 'users', 0, '{"User.Audit":false,"Permission.Audit":true}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
       ('user', 2, '{"kind":"self"}', 'self', 0, '{"Permission.Audit":false}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  );
  const migrationSql = migrationSqlByFilename.find(([filename]) => filename === '0115_rename_access_permissions.sql')![1];
  db.run(migrationSql);

  const [result] = db.exec('SELECT scope_key, values_json FROM access_records ORDER BY id');
  const rows = result!.values.map(([scopeKey, valuesJson]) => [scopeKey, JSON.parse(String(valuesJson))]);
  assertEquals(rows, [
    ['upstreams', { 'Model.Use': true }],
    ['upstreams', { 'Model.Use': true, 'Upstream.Edit': 'models', 'Upstream.View': true }],
    ['users', { 'User.ViewStats': false, 'Permission.View': true }],
    ['self', { 'Permission.View': false }],
  ]);
});

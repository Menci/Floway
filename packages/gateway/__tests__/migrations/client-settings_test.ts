import { expect, test } from 'vitest';

import { createSqlJsDatabase, migrationSqlByFilename } from '../repo/test-sqlite.ts';

const MIGRATION = '0109_client_settings.sql';

test('migration 0109 migrates api_keys randomize and retention settings, drops old columns, preserves enabled, and enforces constraints', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === MIGRATION) {
        db.run(
          `INSERT INTO api_keys
           (id, user_id, name, key, enabled, created_at, upstream_ids, randomize_upstreams, deleted_at, dump_retention_seconds, server_secret, responses_retention_seconds)
           VALUES
             ('key-default', 1, 'Default', 'raw-default', 1, '2026-01-01T00:00:00.000Z', NULL, 0, NULL, NULL, '${'10'.repeat(32)}', 0),
             ('key-rand', 1, 'Rand', 'raw-rand', 0, '2026-01-01T00:00:00.000Z', '["up_a"]', 1, NULL, NULL, '${'20'.repeat(32)}', 0),
             ('key-ret', 1, 'Ret', 'raw-ret', 1, '2026-01-01T00:00:00.000Z', NULL, 0, NULL, 3600, '${'30'.repeat(32)}', 604800),
             ('key-both', 1, 'Both', 'raw-both', 1, '2026-01-01T00:00:00.000Z', NULL, 1, NULL, NULL, '${'40'.repeat(32)}', 86400),
             ('key-deleted', 1, 'Deleted', 'raw-deleted', 0, '2026-01-01T00:00:00.000Z', NULL, 1, '2026-01-02T00:00:00.000Z', NULL, '${'50'.repeat(32)}', 86400)`,
        );
      }
      db.run(sql);
    }

    const columns = (db.exec('PRAGMA table_info(api_keys)')[0]?.values ?? []).map(row => row[1]);
    expect(columns).toContain('enabled');
    expect(columns).not.toContain('randomize_upstreams');
    expect(columns).not.toContain('responses_retention_seconds');
    expect(db.exec('SELECT id, enabled FROM api_keys ORDER BY id')[0]?.values).toEqual([
      ['key-both', 1],
      ['key-default', 1],
      ['key-deleted', 0],
      ['key-rand', 0],
      ['key-ret', 1],
    ]);

    const migrated = (db.exec(
      'SELECT scope, scope_id, settings_json FROM client_settings ORDER BY scope, scope_id',
    )[0]?.values ?? []).map(([scope, scopeId, json]) => ({
      scope,
      scopeId,
      settings: JSON.parse(String(json)),
    }));
    expect(migrated).toEqual([
      { scope: 'key', scopeId: 'key-both', settings: { randomizeUpstreams: true, openaiResponsesRetentionSeconds: 86400 } },
      { scope: 'key', scopeId: 'key-deleted', settings: { randomizeUpstreams: true } },
      { scope: 'key', scopeId: 'key-rand', settings: { randomizeUpstreams: true } },
      { scope: 'key', scopeId: 'key-ret', settings: { openaiResponsesRetentionSeconds: 604800 } },
    ]);

    db.run(
      `INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
       VALUES ('global', 'global', '{"earlyStreamResponse":{"mode":"all","value":true}}', '2026-01-01T00:00:00.000Z')`,
    );
    db.run(
      `INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
       VALUES ('user', '1', '{"earlyStreamResponse":{"mode":"all","value":false}}', '2026-01-01T00:00:00.000Z')`,
    );
    db.run(
      `INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
       VALUES ('key', 'key-1', '{"earlyStreamResponse":{"mode":"per-protocol","protocols":{"openaiResponses":true}}}', '2026-01-01T00:00:00.000Z')`,
    );

    expect(() =>
      db.run(
        `INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
         VALUES ('global', 'other', '{}', '2026-01-01T00:00:00.000Z')`,
      )).toThrow();
    expect(() =>
      db.run(
        `INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
         VALUES ('user', '', '{}', '2026-01-01T00:00:00.000Z')`,
      )).toThrow();
    expect(() =>
      db.run(
        `INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
         VALUES ('invalid', '1', '{}', '2026-01-01T00:00:00.000Z')`,
      )).toThrow();
  } finally {
    db.close();
  }
});

test('migration 0109 triggers schedule responses expiration sweeps across global, user, and key scopes', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [, sql] of migrationSqlByFilename) db.run(sql);

    db.run(
      `INSERT INTO api_keys (id, user_id, name, key, created_at, upstream_ids, deleted_at, dump_retention_seconds, server_secret)
       VALUES ('key-trig', 1, 'Trig', 'raw-trig', '2026-01-01T00:00:00.000Z', NULL, NULL, NULL, '${'aa'.repeat(32)}')`,
    );
    db.run(
      `INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
       VALUES ('global', 'global', '{"openaiResponsesRetentionSeconds":172800}', '2026-01-01T00:00:00.000Z')`,
    );
    db.run(
      `INSERT INTO responses_items (id, api_key_id, payload_json, item_hash, payload_hash, payload_file_key, refreshed_at)
       VALUES ('item-1', 'key-trig', '{}', 'ih', 'ph', NULL, 86400000)`,
    );

    // Effective retention is 2 days (172800s), so due_at = 86400000 + 2*86400000 + 86400000 + 1 = 345600001.
    expect(db.exec("SELECT due_at FROM expiration_sweeps WHERE domain = 'responses' AND key_id = 'key-trig'")[0]?.values)
      .toEqual([[345600001]]);

    // User override reschedules affected keys to due_at = 0.
    db.run(
      `INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
       VALUES ('user', '1', '{"openaiResponsesRetentionSeconds":86400}', '2026-01-01T00:00:01.000Z')`,
    );
    expect(db.exec("SELECT due_at FROM expiration_sweeps WHERE domain = 'responses' AND key_id = 'key-trig'")[0]?.values)
      .toEqual([[0]]);

    // Reset due_at and verify global delete reschedules too.
    db.run("UPDATE expiration_sweeps SET due_at = 999999 WHERE domain = 'responses' AND key_id = 'key-trig'");
    db.run("DELETE FROM client_settings WHERE scope = 'global' AND scope_id = 'global'");
    expect(db.exec("SELECT due_at FROM expiration_sweeps WHERE domain = 'responses' AND key_id = 'key-trig'")[0]?.values)
      .toEqual([[0]]);
  } finally {
    db.close();
  }
});

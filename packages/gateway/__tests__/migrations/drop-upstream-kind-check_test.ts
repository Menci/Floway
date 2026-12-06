import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { migrationSqlByFilename } from '../repo/test-sqlite.ts';

const MIGRATION = '0105_drop_upstream_kind_check.sql';

test('migration 0105 drops the upstreams.kind enum check while preserving referencing rows and cascades', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === MIGRATION) {
      db.exec(`
        INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, hue, model_prefix, model_prefix_addressable, model_prefix_listed)
        VALUES ('up_azure', 'azure', 'Azure', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"endpoint":"https://a.openai.azure.com"}', 210, 'az/', 'both', 'prefixed');
        INSERT INTO proxies (id, name, url, created_at, updated_at)
        VALUES ('px_1', 'Proxy', 'http://127.0.0.1:8080', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        INSERT INTO proxy_upstream_backoffs (proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at)
        VALUES ('px_1', 'up_azure', 2, 1700000000000, 'boom', 1690000000000);
        INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
        VALUES ('up_azure', 'gpt', 'gpt-prod', 'chat', 'manual', 1, '{"id":"gpt"}');
        INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
        VALUES ('up_azure', 0, 'gpt-prod', 'gpt', 'chat', '{"upstreamModelId":"gpt-prod"}');
      `);
      expect(() => db.prepare("INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, hue) VALUES ('up_v0', 'vertex', 'Vertex', '', '', '{}', 0)").run()).toThrow();
    }
    db.exec(sql);
    if (filename === MIGRATION) break;
  }

  expect(db.prepare("SELECT id, kind, model_prefix, model_prefix_listed FROM upstreams WHERE id = 'up_azure'").get())
    .toEqual({ id: 'up_azure', kind: 'azure', model_prefix: 'az/', model_prefix_listed: 'prefixed' });
  expect(db.prepare('SELECT proxy_id, upstream_id, fail_count, last_error FROM proxy_upstream_backoffs').all())
    .toEqual([{ proxy_id: 'px_1', upstream_id: 'up_azure', fail_count: 2, last_error: 'boom' }]);
  expect(db.prepare('SELECT upstream_id, model_id, disabled FROM upstream_models').all())
    .toEqual([{ upstream_id: 'up_azure', model_id: 'gpt', disabled: 1 }]);
  expect(db.prepare('SELECT upstream_id, position, public_model_id FROM upstream_manual_models').all())
    .toEqual([{ upstream_id: 'up_azure', position: 0, public_model_id: 'gpt' }]);

  db.prepare("INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, hue) VALUES ('up_vertex', 'vertex', 'Vertex', '', '', '{}', 0)").run();
  db.prepare("INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, hue) VALUES ('up_future', 'future-kind', 'Future', '', '', '{}', 0)").run();
  expect(() => db.prepare("INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, hue) VALUES ('bad', '', 'Bad', '', '', '{}', 0)").run()).toThrow();

  // The children still cascade from the rebuilt parent.
  db.prepare("DELETE FROM upstreams WHERE id = 'up_azure'").run();
  expect(db.prepare('SELECT count(*) AS n FROM upstream_models').get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT count(*) AS n FROM upstream_manual_models').get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT count(*) AS n FROM proxy_upstream_backoffs').get()).toEqual({ n: 0 });

  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name").all() as { name: string }[]).map(row => row.name);
  expect(indexes).toEqual(expect.arrayContaining([
    'idx_proxy_upstream_backoffs_upstream',
    'idx_upstream_models_model_id',
    'idx_upstream_models_upstream_active',
    'idx_upstreams_kind_enabled_sort',
    'idx_upstreams_model_prefix',
    'idx_upstreams_sort',
  ]));
  expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '_migration_0105_%'").get()).toEqual({ n: 0 });

  db.close();
});

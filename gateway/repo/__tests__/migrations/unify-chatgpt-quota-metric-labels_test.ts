import { expect, test } from 'vitest';

import { SqlRepo } from '../../src/sql.ts';
import { UPSTREAM_METRICS_INTERVAL_MS } from '../../src/upstreams/metrics-sql.ts';
import { createSqlJsDatabase, migrationSqlByFilename, wrapSqlJsDatabase } from '../test-sqlite.ts';

const MIGRATION = '0131_unify_chatgpt_quota_metric_labels.sql';

const bucket = (timestamp: number): number => Math.floor(timestamp / UPSTREAM_METRICS_INTERVAL_MS);

test('migration 0131 folds legacy ChatGPT default quota metric labels into codex and resolves same-bucket collisions by latest timestamp', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === MIGRATION) break;
      db.run(sql);
    }

    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES
        (
          'up_chatgpt', 'chatgpt', 'ChatGPT', 1, 5, 0,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '{"accounts":[{"email":"a@example.com","chatgptAccountId":"acc_1","chatgptUserId":"usr_1","planType":"plus"}]}',
          NULL, '{}', '[]', '[]',
          NULL, NULL, NULL,
          0, NULL,
          NULL, NULL, 0,
          210
        ),
        (
          'up_chatgpt_disabled', 'chatgpt', 'ChatGPT Disabled', 0, 0, 1,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '{"accounts":[{"email":"b@example.com","chatgptAccountId":"acc_2","chatgptUserId":"usr_2","planType":"pro"}]}',
          NULL, '{}', '[]', '[]',
          NULL, NULL, NULL,
          0, NULL,
          NULL, NULL, 0,
          220
        ),
        (
          'up_other', 'custom', 'Other', 1, 0, 2,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
          NULL, '{}', '[]', '[]',
          NULL, NULL, NULL,
          0, NULL,
          NULL, NULL, 0,
          230
        )
    `);

    const seed = (upstreamId: string, name: string, labels: Record<string, string | number>, timestamp: number, value: number): void => {
      db.run(
        `INSERT INTO upstream_metrics (upstream_id, metric_name, metric_labels, bucket, timestamp, value)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [upstreamId, name, JSON.stringify(labels), bucket(timestamp), timestamp, value],
      );
    };

    // Solo legacy rows across both 5h (18000s) and 7d (604800s) windows.
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 60_000 + 10_000, 21);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: '', window_seconds: 604_800 }, 60_000 + 15_000, 44);

    // Same-bucket collision: premium vs empty without existing codex (premium newer).
    seed('up_chatgpt', 'quota.window.used_percent', { limit: '', window_seconds: 18_000 }, 120_000 + 5_000, 30);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 120_000 + 25_000, 35);

    // Same-bucket collision: premium vs empty without existing codex (empty newer).
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 180_000 + 5_000, 40);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: '', window_seconds: 18_000 }, 180_000 + 25_000, 45);

    // Same-bucket collision: exact timestamp tie between premium and empty without existing codex.
    seed('up_chatgpt', 'quota.window.used_percent', { limit: '', window_seconds: 18_000 }, 240_000 + 10_000, 50);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 240_000 + 10_000, 51);

    // Same-bucket collision with existing codex: legacy sample is newer.
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'codex', window_seconds: 18_000 }, 300_000 + 10_000, 60);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 300_000 + 20_000, 62);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: '', window_seconds: 18_000 }, 300_000 + 40_000, 65);

    // Same-bucket collision with existing codex: existing codex is newer.
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'codex', window_seconds: 18_000 }, 360_000 + 40_000, 70);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 360_000 + 10_000, 68);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: '', window_seconds: 18_000 }, 360_000 + 20_000, 69);

    // Same-bucket collision with existing codex: exact timestamp tie keeps existing codex.
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'codex', window_seconds: 18_000 }, 420_000 + 30_000, 80);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 420_000 + 30_000, 81);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: '', window_seconds: 18_000 }, 420_000 + 30_000, 82);

    // Explicitly named ChatGPT limits and unrelated ChatGPT metrics stay intact.
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'codex_bengalfox', window_seconds: 18_000 }, 60_000 + 12_000, 11);
    seed('up_chatgpt', 'quota.window.used_percent', { limit: 'images', window_seconds: 604_800 }, 60_000 + 14_000, 12);
    seed('up_chatgpt', 'credits.balance', {}, 60_000 + 16_000, 9.5);

    // Disabled ChatGPT upstream is still migrated.
    seed('up_chatgpt_disabled', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 60_000 + 5_000, 19);

    // Non-ChatGPT and deleted upstreams stay untouched.
    seed('up_other', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 60_000 + 5_000, 77);
    seed('up_other', 'quota.window.used_percent', { limit: '', window_seconds: 18_000 }, 120_000 + 5_000, 78);
    seed('up_deleted', 'quota.window.used_percent', { limit: 'premium', window_seconds: 18_000 }, 60_000 + 5_000, 88);

    const migrationSql = migrationSqlByFilename.find(([filename]) => filename === MIGRATION)![1];
    db.run(migrationSql);

    const readRawRows = () => (db.exec(
      'SELECT upstream_id, metric_name, metric_labels, bucket, timestamp, value FROM upstream_metrics ORDER BY upstream_id, bucket, metric_name, metric_labels',
    )[0]?.values ?? []);

    const afterFirstRun = readRawRows();

    // Verify canonical raw JSON key serialization and exact winning samples.
    expect(afterFirstRun).toEqual([
      ['up_chatgpt', 'credits.balance', '{}', 1, 76_000, 9.5],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"codex","window_seconds":18000}', 1, 70_000, 21],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"codex","window_seconds":604800}', 1, 75_000, 44],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"codex_bengalfox","window_seconds":18000}', 1, 72_000, 11],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"images","window_seconds":604800}', 1, 74_000, 12],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"codex","window_seconds":18000}', 2, 145_000, 35],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"codex","window_seconds":18000}', 3, 205_000, 45],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"codex","window_seconds":18000}', 4, 250_000, 51],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"codex","window_seconds":18000}', 5, 340_000, 65],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"codex","window_seconds":18000}', 6, 400_000, 70],
      ['up_chatgpt', 'quota.window.used_percent', '{"limit":"codex","window_seconds":18000}', 7, 450_000, 80],
      ['up_chatgpt_disabled', 'quota.window.used_percent', '{"limit":"codex","window_seconds":18000}', 1, 65_000, 19],
      ['up_deleted', 'quota.window.used_percent', '{"limit":"premium","window_seconds":18000}', 1, 65_000, 88],
      ['up_other', 'quota.window.used_percent', '{"limit":"premium","window_seconds":18000}', 1, 65_000, 77],
      ['up_other', 'quota.window.used_percent', '{"limit":"","window_seconds":18000}', 2, 125_000, 78],
    ]);

    // Re-running the migration is a no-op.
    db.run(migrationSql);
    expect(readRawRows()).toEqual(afterFirstRun);

    // Migrated rows share the exact canonical primary key used by SqlUpstreamMetricsRepo.record.
    const repo = new SqlRepo(wrapSqlJsDatabase(db));
    await repo.upstreamMetrics.record({
      upstreamId: 'up_chatgpt',
      name: 'quota.window.used_percent',
      labels: { limit: 'codex', window_seconds: 18_000 },
      timestamp: 60_000 + 50_000,
      value: 29,
    });
    const bucketOneFiveHour = await repo.upstreamMetrics.query('up_chatgpt', 60_000, 120_000, 60_000);
    expect(bucketOneFiveHour.filter(r => r.name === 'quota.window.used_percent' && r.labels.limit === 'codex' && r.labels.window_seconds === 18_000))
      .toEqual([
        {
          upstreamId: 'up_chatgpt',
          name: 'quota.window.used_percent',
          labels: { limit: 'codex', window_seconds: 18_000 },
          timestamp: 110_000,
          value: 29,
        },
      ]);
  } finally {
    db.close();
  }
});

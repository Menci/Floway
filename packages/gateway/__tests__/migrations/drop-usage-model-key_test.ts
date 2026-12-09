import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { migrationSqlByFilename } from '../repo/test-sqlite.ts';

const MIGRATION = '0106_drop_usage_model_key.sql';

test('migration 0106 drops usage.model_key and usage_requests.model_key while folding colliding buckets with exact decimal sums', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === MIGRATION) {
      db.exec(`
        -- Non-colliding single rows (NULL and non-NULL upstream)
        INSERT INTO usage (key_id, model, upstream, model_key, hour, pricing_selector, metric, quantity, unit_price) VALUES
          ('key-1', 'gpt-5.4', NULL, 'gpt-5.4', '2026-10-01T00', '{}', 'input_tokens', '1234', '0.0000025'),
          ('key-1', 'gpt-5.4', 'up_chatgpt', 'gpt-5.4', '2026-10-01T00', '{}', 'output_tokens', '56', NULL);

        -- Colliding Copilot variants with identical unit_price (3 rows)
        INSERT INTO usage (key_id, model, upstream, model_key, hour, pricing_selector, metric, quantity, unit_price) VALUES
          ('key-1', 'claude-opus-4-6', 'up_copilot', 'claude-opus-4.6', '2026-10-01T00', '{}', 'input_tokens', '100', '0.000005'),
          ('key-1', 'claude-opus-4-6', 'up_copilot', 'claude-opus-4.6-1m', '2026-10-01T00', '{}', 'input_tokens', '250', '0.000005'),
          ('key-1', 'claude-opus-4-6', 'up_copilot', 'claude-opus-4.6-xhigh', '2026-10-01T00', '{}', 'input_tokens', '50', '0.000005');

        -- Different pricing_selector stays separate
        INSERT INTO usage (key_id, model, upstream, model_key, hour, pricing_selector, metric, quantity, unit_price) VALUES
          ('key-1', 'claude-opus-4-6', 'up_copilot', 'claude-opus-4.6-fast', '2026-10-01T00', '{"serviceTier":"fast"}', 'input_tokens', '90', '0.00003');

        -- Exact decimal edge cases:
        --   12.5 + 0.5 = 13 (trailing dot stripped)
        --   0.05 + 0.05 = 0.1 (trailing zero stripped, leading 0 preserved)
        --   0.005 + 0.005 = 0.01 (internal zero after decimal preserved)
        --   0 + 0 = 0
        --   999999999 + 1 = 1000000000 (fast-path integer carry; also tests 12-digit boundary)
        --   999999999999 + 1 = 1000000000000 (12-digit fast-path ceiling)
        --   1000000000000 + 1 = 1000000000001 (13-digit fallback to exact base-10^9 CTE)
        --   9223372036854775807 + 9223372036854775807 = 18446744073709551614 (above 64-bit signed max)
        --   99999999999999999999 + 1 = 100000000000000000000 (20 digits; verifies TOTAL never overflows)
        --   10 + 0.000000000001 = 10.000000000001 (mixed integer and high-precision fraction)
        --   empty-string upstream folds with NULL upstream into NULL
        --   non-NULL price with higher rowid wins even when multi-digit rowid crosses 9 -> 10
        INSERT INTO usage (key_id, model, upstream, model_key, hour, pricing_selector, metric, quantity, unit_price) VALUES
          ('key-2', 'audio-strip-dot', 'up_custom', 'wire-a', '2026-10-01T00', '{}', 'input_audio_seconds', '12.5', '0.0001'),
          ('key-2', 'audio-strip-dot', 'up_custom', 'wire-b', '2026-10-01T00', '{}', 'input_audio_seconds', '0.5', NULL),
          ('key-2', 'audio-sub-one', 'up_custom', 'wire-a', '2026-10-01T00', '{}', 'input_audio_seconds', '0.05', NULL),
          ('key-2', 'audio-sub-one', 'up_custom', 'wire-b', '2026-10-01T00', '{}', 'input_audio_seconds', '0.05', '0.0002'),
          ('key-2', 'audio-leading-zero', 'up_custom', 'wire-a', '2026-10-01T00', '{}', 'input_audio_seconds', '0.005', NULL),
          ('key-2', 'audio-leading-zero', 'up_custom', 'wire-b', '2026-10-01T00', '{}', 'input_audio_seconds', '0.005', NULL),
          ('key-2', 'zeros', 'up_custom', 'wire-a', '2026-10-01T00', '{}', 'input_tokens', '0', '0.0001'),
          ('key-2', 'zeros', 'up_custom', 'wire-b', '2026-10-01T00', '{}', 'input_tokens', '0', '0.0002'),
          ('key-2', 'limb-carry', 'up_custom', 'wire-a', '2026-10-01T00', '{}', 'input_tokens', '999999999', '0.0001'),
          ('key-2', 'limb-carry', 'up_custom', 'wire-b', '2026-10-01T00', '{}', 'input_tokens', '1', '0.0001'),
          ('key-2', 'fast-ceiling', 'up_custom', 'wire-a', '2026-10-01T00', '{}', 'input_tokens', '999999999999', '0.0009'),
          ('key-2', 'fast-ceiling', 'up_custom', 'wire-b', '2026-10-01T00', '{}', 'input_tokens', '1', '0.0001'),
          ('key-2', 'slow-threshold', 'up_custom', 'wire-a', '2026-10-01T00', '{}', 'input_tokens', '1000000000000', '0.0009'),
          ('key-2', 'slow-threshold', 'up_custom', 'wire-b', '2026-10-01T00', '{}', 'input_tokens', '1', '0.0001'),
          ('key-2', 'big-int', 'up_custom', 'wire-a', '2026-10-01T00', '{}', 'input_tokens', '9223372036854775807', '0.0001'),
          ('key-2', 'big-int', 'up_custom', 'wire-b', '2026-10-01T00', '{}', 'input_tokens', '9223372036854775807', '0.0001'),
          ('key-2', 'twenty-digits', NULL, 'wire-a', '2026-10-01T00', '{}', 'input_tokens', '99999999999999999999', '0.0001'),
          ('key-2', 'twenty-digits', '', 'wire-b', '2026-10-01T00', '{}', 'input_tokens', '1', '0.0002'),
          ('key-2', 'mixed-scale', 'up_custom', 'wire-a', '2026-10-01T00', '{}', 'input_audio_seconds', '10', '0.0001'),
          ('key-2', 'mixed-scale', 'up_custom', 'wire-b', '2026-10-01T00', '{}', 'input_audio_seconds', '0.000000000001', '0.0001');

        INSERT INTO usage_requests (key_id, model, upstream, model_key, hour, pricing_selector, requests) VALUES
          ('key-1', 'gpt-5.4', NULL, 'gpt-5.4', '2026-10-01T00', '{}', 4),
          ('key-1', 'claude-opus-4-6', 'up_copilot', 'claude-opus-4.6', '2026-10-01T00', '{}', 2),
          ('key-1', 'claude-opus-4-6', 'up_copilot', 'claude-opus-4.6-1m', '2026-10-01T00', '{}', 3),
          ('key-1', 'claude-opus-4-6', 'up_copilot', 'claude-opus-4.6-xhigh', '2026-10-01T00', '{}', 5),
          ('key-1', 'claude-opus-4-6', 'up_copilot', 'claude-opus-4.6-fast', '2026-10-01T00', '{"serviceTier":"fast"}', 1);
      `);
    }
    db.exec(sql);
    if (filename === MIGRATION) break;
  }

  const usageColumns = (db.prepare('PRAGMA table_info(usage)').all() as { name: string }[]).map(row => row.name);
  expect(usageColumns).toEqual(['key_id', 'model', 'upstream', 'hour', 'pricing_selector', 'metric', 'quantity', 'unit_price']);

  const requestColumns = (db.prepare('PRAGMA table_info(usage_requests)').all() as { name: string }[]).map(row => row.name);
  expect(requestColumns).toEqual(['key_id', 'model', 'upstream', 'hour', 'pricing_selector', 'requests']);

  expect(
    db.prepare('SELECT key_id, model, upstream, pricing_selector, metric, quantity, unit_price FROM usage ORDER BY key_id, model, COALESCE(upstream, \'\'), pricing_selector, metric').all(),
  ).toEqual([
    { key_id: 'key-1', model: 'claude-opus-4-6', upstream: 'up_copilot', pricing_selector: '{"serviceTier":"fast"}', metric: 'input_tokens', quantity: '90', unit_price: '0.00003' },
    { key_id: 'key-1', model: 'claude-opus-4-6', upstream: 'up_copilot', pricing_selector: '{}', metric: 'input_tokens', quantity: '400', unit_price: '0.000005' },
    { key_id: 'key-1', model: 'gpt-5.4', upstream: null, pricing_selector: '{}', metric: 'input_tokens', quantity: '1234', unit_price: '0.0000025' },
    { key_id: 'key-1', model: 'gpt-5.4', upstream: 'up_chatgpt', pricing_selector: '{}', metric: 'output_tokens', quantity: '56', unit_price: null },
    { key_id: 'key-2', model: 'audio-leading-zero', upstream: 'up_custom', pricing_selector: '{}', metric: 'input_audio_seconds', quantity: '0.01', unit_price: null },
    { key_id: 'key-2', model: 'audio-strip-dot', upstream: 'up_custom', pricing_selector: '{}', metric: 'input_audio_seconds', quantity: '13', unit_price: '0.0001' },
    { key_id: 'key-2', model: 'audio-sub-one', upstream: 'up_custom', pricing_selector: '{}', metric: 'input_audio_seconds', quantity: '0.1', unit_price: '0.0002' },
    { key_id: 'key-2', model: 'big-int', upstream: 'up_custom', pricing_selector: '{}', metric: 'input_tokens', quantity: '18446744073709551614', unit_price: '0.0001' },
    { key_id: 'key-2', model: 'fast-ceiling', upstream: 'up_custom', pricing_selector: '{}', metric: 'input_tokens', quantity: '1000000000000', unit_price: '0.0001' },
    { key_id: 'key-2', model: 'limb-carry', upstream: 'up_custom', pricing_selector: '{}', metric: 'input_tokens', quantity: '1000000000', unit_price: '0.0001' },
    { key_id: 'key-2', model: 'mixed-scale', upstream: 'up_custom', pricing_selector: '{}', metric: 'input_audio_seconds', quantity: '10.000000000001', unit_price: '0.0001' },
    { key_id: 'key-2', model: 'slow-threshold', upstream: 'up_custom', pricing_selector: '{}', metric: 'input_tokens', quantity: '1000000000001', unit_price: '0.0001' },
    { key_id: 'key-2', model: 'twenty-digits', upstream: null, pricing_selector: '{}', metric: 'input_tokens', quantity: '100000000000000000000', unit_price: '0.0002' },
    { key_id: 'key-2', model: 'zeros', upstream: 'up_custom', pricing_selector: '{}', metric: 'input_tokens', quantity: '0', unit_price: '0.0002' },
  ]);

  expect(
    db.prepare('SELECT key_id, model, upstream, pricing_selector, requests FROM usage_requests ORDER BY key_id, model, COALESCE(upstream, \'\'), pricing_selector').all(),
  ).toEqual([
    { key_id: 'key-1', model: 'claude-opus-4-6', upstream: 'up_copilot', pricing_selector: '{"serviceTier":"fast"}', requests: 1 },
    { key_id: 'key-1', model: 'claude-opus-4-6', upstream: 'up_copilot', pricing_selector: '{}', requests: 10 },
    { key_id: 'key-1', model: 'gpt-5.4', upstream: null, pricing_selector: '{}', requests: 4 },
  ]);

  // Unique constraints enforce identity without model_key.
  expect(() => db.prepare("INSERT INTO usage (key_id, model, upstream, hour, pricing_selector, metric, quantity, unit_price) VALUES ('key-1', 'gpt-5.4', NULL, '2026-10-01T00', '{}', 'input_tokens', '1', NULL)").run()).toThrow();
  expect(() => db.prepare("INSERT INTO usage_requests (key_id, model, upstream, hour, pricing_selector, requests) VALUES ('key-1', 'gpt-5.4', NULL, '2026-10-01T00', '{}', 1)").run()).toThrow();

  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' AND tbl_name IN ('usage', 'usage_requests') ORDER BY name").all() as { name: string }[]).map(row => row.name);
  expect(indexes).toEqual([
    'idx_usage_metric_hour',
    'idx_usage_metric_identity',
    'idx_usage_metric_key_hour',
    'idx_usage_requests_hour',
    'idx_usage_requests_identity',
    'idx_usage_requests_key_hour',
  ]);

  db.close();
});

test('migration 0106 succeeds cleanly on empty usage tables', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const [filename, sql] of migrationSqlByFilename) {
    db.exec(sql);
    if (filename === MIGRATION) break;
  }
  expect(db.prepare('SELECT count(*) AS n FROM usage').get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT count(*) AS n FROM usage_requests').get()).toEqual({ n: 0 });
  db.close();
});

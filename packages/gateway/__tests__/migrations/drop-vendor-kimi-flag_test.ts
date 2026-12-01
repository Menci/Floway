import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { decodeUpstreamFlagOverrides, decodeUpstreamManualModel, decodeUpstreamModel } from '../../src/repo/upstream-codecs.ts';
import { migrationSqlByFilename } from '../repo/test-sqlite.ts';
import { parseFlagOverridesWire } from '@floway-dev/upstream';

const MIGRATION = '0104_drop_vendor_kimi_flag.sql';

test('migration 0104 removes vendor-kimi from upstreams, manual models, and cached upstream_models', () => {
  const db = new DatabaseSync(':memory:');
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === MIGRATION) {
      db.prepare(`
        INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, flag_overrides, hue)
        VALUES ('up_kimi', 'kimi-code', 'Kimi', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}', ?, 210)
      `).run(JSON.stringify({ 'vendor-kimi': true, 'vendor-qwen': false }));

      db.prepare(`
        INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
        VALUES ('up_kimi', 0, 'm-manual', 'm-manual', 'chat', ?)
      `).run(JSON.stringify({
        upstreamModelId: 'm-manual',
        kind: 'chat',
        endpoints: { openaiChatCompletions: {} },
        flagOverrides: { 'vendor-kimi': true, 'usage-exclusive-cached-tokens': true },
      }));

      db.prepare(`
        INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
        VALUES ('up_kimi', 'm-cached', 'm-cached', 'chat', 'auto', 0, ?)
      `).run(JSON.stringify({
        id: 'm-cached',
        upstreamModelId: 'm-cached',
        kind: 'chat',
        limits: {},
        endpoints: { openaiChatCompletions: {} },
        opaqueBlobCompatibilityScope: { bindToUpstream: true },
        enabledFlags: ['vendor-kimi', 'strip-billing-attribution'],
        flagOverrides: { 'vendor-kimi': true, 'strip-billing-attribution': true },
      }));

      db.prepare(`
        INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
        VALUES ('up_kimi', 'm-only-kimi', 'm-only-kimi', 'chat', 'auto', 0, ?)
      `).run(JSON.stringify({
        id: 'm-only-kimi',
        upstreamModelId: 'm-only-kimi',
        kind: 'chat',
        limits: {},
        endpoints: { openaiChatCompletions: {} },
        opaqueBlobCompatibilityScope: { bindToUpstream: true },
        enabledFlags: ['vendor-kimi'],
      }));
    }
    db.exec(sql);
    if (filename === MIGRATION) break;
  }

  const upstream = db.prepare("SELECT flag_overrides FROM upstreams WHERE id = 'up_kimi'").get() as { flag_overrides: string };
  const overrides = decodeUpstreamFlagOverrides(upstream.flag_overrides, 'up_kimi');
  expect(overrides).toEqual({ 'vendor-qwen': false });
  expect(() => parseFlagOverridesWire(overrides)).not.toThrow();

  const manual = db.prepare("SELECT config_json FROM upstream_manual_models WHERE upstream_id = 'up_kimi'").get() as { config_json: string };
  expect(decodeUpstreamManualModel(manual.config_json, 'up_kimi').flagOverrides).toEqual({
    'usage-exclusive-cached-tokens': true,
  });

  const cached = db.prepare("SELECT model_json FROM upstream_models WHERE upstream_id = 'up_kimi' AND model_id = 'm-cached'").get() as { model_json: string };
  const decodedCached = decodeUpstreamModel(cached.model_json, 'up_kimi');
  expect(decodedCached.enabledFlags).toEqual(new Set(['strip-billing-attribution']));
  expect(decodedCached.flagOverrides).toEqual({ 'strip-billing-attribution': true });

  const onlyKimi = db.prepare("SELECT model_json FROM upstream_models WHERE upstream_id = 'up_kimi' AND model_id = 'm-only-kimi'").get() as { model_json: string };
  expect(decodeUpstreamModel(onlyKimi.model_json, 'up_kimi').enabledFlags).toEqual(new Set());

  db.close();
});

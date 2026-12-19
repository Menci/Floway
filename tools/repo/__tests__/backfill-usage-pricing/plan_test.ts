import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { test } from 'vitest';

import { renderD1Statement } from '../../src/backfill-usage-pricing/d1-database.ts';
import type { ToolDatabase } from '../../src/backfill-usage-pricing/database.ts';
import { openNodeDatabase } from '../../src/backfill-usage-pricing/node-database.ts';
import { applyPlan, buildPlan, parsePlan } from '../../src/backfill-usage-pricing/plan.ts';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

const createDatabase = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'floway-tools-plan-'));
  const path = join(directory, 'floway.db');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE upstreams (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL,
      sort_order INTEGER NOT NULL, created_at TEXT NOT NULL, config_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      models_cache_revision INTEGER, models_cache_fetched_at INTEGER
    );
    CREATE TABLE upstream_manual_models (
      upstream_id TEXT NOT NULL, position INTEGER NOT NULL,
      upstream_model_id TEXT NOT NULL, public_model_id TEXT NOT NULL,
      kind TEXT NOT NULL, config_json TEXT NOT NULL,
      PRIMARY KEY (upstream_id, position)
    );
    CREATE TABLE upstream_models (
      upstream_id TEXT NOT NULL, model_id TEXT NOT NULL,
      upstream_model_id TEXT NOT NULL, kind TEXT NOT NULL,
      source TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, model_json TEXT NOT NULL,
      PRIMARY KEY (upstream_id, model_id, kind)
    );
    CREATE TABLE usage (
      key_id TEXT NOT NULL, model TEXT NOT NULL, upstream TEXT,
      hour TEXT NOT NULL, pricing_selector TEXT NOT NULL, metric TEXT NOT NULL,
      quantity TEXT NOT NULL, unit_price TEXT
    );
    CREATE UNIQUE INDEX idx_usage_metric_identity
      ON usage (key_id, model, COALESCE(upstream, ''), hour, pricing_selector, metric);
  `);
  const pricing = { entries: [{ rates: { input_tokens: '0.01' } }] };
  const manualModel = { kind: 'generation', endpoints: { openaiResponses: {} }, upstreamModelId: 'wire', publicModelId: 'public', pricing };
  db.prepare('INSERT INTO upstreams VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('azure-1', 'azure', 'Azure', 1, 0, '2026-01-01T00:00:00.000Z', JSON.stringify({}), 1, null, null);
  db.prepare('INSERT INTO upstream_manual_models VALUES (?, ?, ?, ?, ?, ?)')
    .run('azure-1', 0, 'wire', 'public', 'generation', JSON.stringify(manualModel));
  db.prepare('INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('key-1', 'public', 'azure-1', '2026-01-01T00', '{}', 'input_tokens', '10', null);
  db.prepare('INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('key-1', 'public', 'azure-1', '2026-01-01T00', '{}', 'output_tokens', '5', null);
  db.close();
  return path;
};

const intent = {
  upstream: 'azure-1',
  model: 'public',
  startHour: '2026-01-01T00',
  endHour: '2026-01-02T00',
  timezone: 'UTC',
  metrics: ['input_tokens', 'output_tokens'] as const,
  mode: 'fill' as const,
};

test('plan and apply share one guarded SQL path and preserve missing metric prices', async () => {
  const read = await openNodeDatabase(await createDatabase(), 'read');
  const built = await buildPlan(read, { ...intent, metrics: [...intent.metrics] }, {
    now: Date.UTC(2026, 0, 2),
    createdAt: '2026-01-02T00:00:00.000Z',
  });
  await read.close();
  assertEquals(built.plan.summary, { selectedRows: 2, rowsToUpdate: 1, remainingNullRows: 1 });
  assertEquals(built.plan.operations[0]?.representative, { quantity: '10', realizedCost: '0.1' });
  assertEquals(built.plan.skipped[0]?.metric, 'output_tokens');

  const write = await openNodeDatabase(built.plan.database.kind === 'node' ? built.plan.database.path : '', 'write');
  const result = await applyPlan(write, built.plan);
  assertEquals(result.rowsUpdated, 1);
  assertEquals(result.summary, { remainingNullRows: 1, remainingNullRowsByMetric: { output_tokens: 1 } });
  const rows = await write.query<{ metric: string; unit_price: string | null }>({
    sql: 'SELECT metric, unit_price FROM usage ORDER BY metric',
  });
  assertEquals(rows.rows, [
    { metric: 'input_tokens', unit_price: '0.01' },
    { metric: 'output_tokens', unit_price: null },
  ]);
  await write.close();
});

test('apply rejects stale and tampered plans before writing', async () => {
  const path = await createDatabase();
  const read = await openNodeDatabase(path, 'read');
  const built = await buildPlan(read, { ...intent, metrics: [...intent.metrics] }, { createdAt: '2026-01-02T00:00:00.000Z' });
  await read.close();

  const tampered = JSON.stringify({ ...built.plan, summary: { ...built.plan.summary, rowsToUpdate: 99 } });
  await assertRejects(() => Promise.resolve(parsePlan(tampered)));
  await assertRejects(() => Promise.resolve(parsePlan(JSON.stringify({ ...built.plan, createdAt: '2026-01-03T00:00:00.000Z' }))));

  const mutate = new DatabaseSync(path);
  mutate.prepare("UPDATE usage SET unit_price = '0.03' WHERE metric = 'input_tokens'").run();
  mutate.close();
  const write = await openNodeDatabase(path, 'write');
  await assertRejects(() => applyPlan(write, built.plan));
  await write.close();
});

test('plan blocks an unpriced historical selector when priced siblings prove an older catalog', async () => {
  const path = await createDatabase();
  const mutate = new DatabaseSync(path);
  mutate.prepare("UPDATE usage SET pricing_selector = ? WHERE metric = 'input_tokens'")
    .run('{"serviceTier":"priority"}');
  mutate.prepare("UPDATE usage SET unit_price = '0.02', hour = '2025-12-31T23' WHERE metric = 'output_tokens'").run();
  mutate.close();

  const read = await openNodeDatabase(path, 'read');
  const built = await buildPlan(read, { ...intent, metrics: ['input_tokens'] });
  await read.close();
  assertEquals(built.plan.blockers.some(blocker => blocker.code === 'historical-selector-drift'), true);
});

test('an unguarded plan keeps the stored catalog out of its apply statement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'floway-tools-unguarded-'));
  const path = join(directory, 'floway.db');
  const filler = JSON.stringify({ id: 'public', upstreamData: 'wire', filler: 'q'.repeat(120_000) });
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE upstreams (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL,
      sort_order INTEGER NOT NULL, created_at TEXT NOT NULL, config_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      models_cache_revision INTEGER, models_cache_fetched_at INTEGER
    );
    CREATE TABLE upstream_manual_models (
      upstream_id TEXT NOT NULL, position INTEGER NOT NULL,
      upstream_model_id TEXT NOT NULL, public_model_id TEXT NOT NULL,
      kind TEXT NOT NULL, config_json TEXT NOT NULL,
      PRIMARY KEY (upstream_id, position)
    );
    CREATE TABLE upstream_models (
      upstream_id TEXT NOT NULL, model_id TEXT NOT NULL,
      upstream_model_id TEXT NOT NULL, kind TEXT NOT NULL,
      source TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, model_json TEXT NOT NULL,
      PRIMARY KEY (upstream_id, model_id, kind)
    );
    CREATE TABLE usage (
      key_id TEXT NOT NULL, model TEXT NOT NULL, upstream TEXT,
      hour TEXT NOT NULL, pricing_selector TEXT NOT NULL, metric TEXT NOT NULL,
      quantity TEXT NOT NULL, unit_price TEXT
    );
    CREATE UNIQUE INDEX idx_usage_metric_identity
      ON usage (key_id, model, COALESCE(upstream, ''), hour, pricing_selector, metric);
  `);
  const pricing = { entries: [{ rates: { input_tokens: '0.01' } }] };
  const manualModel = { kind: 'generation', endpoints: { openaiResponses: {} }, upstreamModelId: 'wire', publicModelId: 'public', pricing };
  db.prepare('INSERT INTO upstreams VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('azure-1', 'azure', 'Azure', 1, 0, '2026-01-01T00:00:00.000Z', JSON.stringify({}), 1, 1, Date.now());
  db.prepare('INSERT INTO upstream_manual_models VALUES (?, ?, ?, ?, ?, ?)')
    .run('azure-1', 0, 'wire', 'public', 'generation', JSON.stringify(manualModel));
  db.prepare('INSERT INTO upstream_models VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('azure-1', 'public', 'wire', 'generation', 'manual', 0, filler);
  db.prepare('INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('key-1', 'public', 'azure-1', '2026-01-01T00', '{}', 'input_tokens', '10', null);
  db.close();

  const read = await openNodeDatabase(path, 'read');
  const built = await buildPlan(read, {
    upstream: 'azure-1', model: 'public',
    startHour: '2026-01-01T00', endHour: '2026-01-02T00', timezone: 'UTC',
    mode: 'fill', metrics: ['input_tokens'],
  }, { createdAt: '2026-01-02T00:00:00.000Z' });
  await read.close();

  // Azure prices from its own config, so the catalog guard is off.
  assertEquals(built.guards.guardModelsCache, false);

  const write = await openNodeDatabase(path, 'write');
  const executed: string[] = [];
  // Node runs the statement; rendering it the way the D1 connector would is
  // what puts its size under assertion, since that is the path with a limit.
  const recording: ToolDatabase = {
    ...write,
    execute: async statement => {
      executed.push(renderD1Statement(statement));
      return await write.execute(statement);
    },
  };
  const result = await applyPlan(recording, built.plan);
  await write.close();

  assertEquals(result.rowsUpdated, 1);
  const applyStatement = executed.find(sql => sql.includes('UPDATE usage'))!;
  // The catalog row never reaches the statement, so its size cannot bound a backfill.
  assertEquals(applyStatement.includes(Buffer.from(filler, 'utf8').toString('hex')), false);
  assertEquals(applyStatement.length < filler.length, true);
});

test('validateUsageSchema rejects an unmigrated usage table that still carries model_key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'floway-tools-legacy-schema-'));
  const path = join(directory, 'floway.db');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE usage (
      key_id TEXT NOT NULL, model TEXT NOT NULL, upstream TEXT, model_key TEXT NOT NULL,
      hour TEXT NOT NULL, pricing_selector TEXT NOT NULL, metric TEXT NOT NULL,
      quantity TEXT NOT NULL, unit_price TEXT
    );
    CREATE UNIQUE INDEX idx_usage_metric_identity
      ON usage (key_id, model, COALESCE(upstream, ''), model_key, hour, pricing_selector, metric);
  `);
  db.close();

  const read = await openNodeDatabase(path, 'read');
  try {
    await assertRejects(() => buildPlan(read, { ...intent, metrics: ['input_tokens'] }));
  } finally {
    await read.close();
  }
});

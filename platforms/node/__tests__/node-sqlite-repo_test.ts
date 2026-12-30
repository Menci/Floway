import { expect, test, vi } from 'vitest';

import { applyMigrations } from '../src/migrate.ts';
import { createNodeSqliteDatabase } from '../src/node-sqlite-database.ts';
import { SqlRepo } from '@floway-dev/gateway-repo';
import type { SqlBindValue, SqlDatabase } from '@floway-dev/platform';
import { assertEquals } from '@floway-dev/test-utils';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

// The repo layer's own suite runs against sql.js, which — like D1 — coerces a
// JS boolean to 0/1. `node:sqlite` rejects it outright, so a bind the Workers
// target tolerates surfaces only here. These drive the real repo through the
// real driver over the real migrations.
//
// `:memory:` keeps the driver and its parameter binding exactly as a deployed
// instance sees them while leaving no file to unlink — node:sqlite holds the
// handle open for the process lifetime, which makes tempfile cleanup fail on
// Windows.
const withRepo = async (fn: (repo: SqlRepo, db: SqlDatabase) => Promise<void>): Promise<void> => {
  const db = createNodeSqliteDatabase(':memory:');
  await applyMigrations(db);
  await fn(new SqlRepo(db), db);
};

const seedKey = (repo: SqlRepo): Promise<void> => repo.apiKeys.save({
  id: 'key_node',
  userId: 1,
  name: 'Node key',
  key: 'raw_node_key',
  serverSecret: '00'.repeat(32),
  createdAt: '2026-07-26T00:00:00.000Z',
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: null,
});

test('group restores and directory snapshots use native SQLite transactions and JSON', () => withRepo(async repo => {
  const first = await repo.groups.create('Ops', 120);
  const second = await repo.groups.create('Research', 210);
  await repo.groups.restore([
    { ...first, name: second.name, memberIds: [1] },
    { ...second, name: first.name, memberIds: [] },
  ]);
  const before = await repo.readUserDirectory();
  expect(before.users.map(user => user.id)).toEqual([1]);
  expect(before.groups).toEqual([
    { ...first, name: second.name },
    { ...second, name: first.name },
  ]);
  expect(before.memberships).toEqual([{ groupId: first.id, userId: 1, createdAt: expect.any(String) }]);
  await expect(repo.groups.restore([
    { ...first, name: 'Duplicate', memberIds: [] },
    { ...second, name: 'duplicate', memberIds: [1] },
  // https://www.sqlite.org/rescode.html#constraint_unique
  ])).rejects.toMatchObject({ errcode: 2067 });
  expect(await repo.readUserDirectory()).toEqual(before);
  await repo.groups.create('\u00c4', 120);
  await repo.groups.create('\u00e4', 120);
  expect((await repo.groups.findByName('\u00c4'))?.name).toBe('\u00c4');
  expect((await repo.groups.findByName('\u00e4'))?.name).toBe('\u00e4');
}));

test('API key timestamp writes and patches preserve unrelated fields', () => withRepo(async repo => {
  await seedKey(repo);

  await repo.apiKeys.setLastUsedAt('key_node', '2026-07-26T12:00:00.000Z');
  const touched = await repo.apiKeys.getById('key_node');
  assertEquals(touched?.lastUsedAt, '2026-07-26T12:00:00.000Z');
  assertEquals(touched?.name, 'Node key');

  // The control-plane edits (PATCH /api/keys/:id, rotate) share the bind.
  const edited = await repo.apiKeys.update('key_node', {
    name: 'Renamed',
    key: 'rotated_key',
    upstreamIds: ['up-a'],
    dumpRetentionSeconds: 3600,
  });
  assertEquals(edited?.name, 'Renamed');
  assertEquals(edited?.upstreamIds, ['up-a']);
  assertEquals(edited?.dumpRetentionSeconds, 3600);
  assertEquals(edited?.lastUsedAt, '2026-07-26T12:00:00.000Z');

  assertEquals((await repo.apiKeys.getById('key_node'))?.name, 'Renamed');
}));

test('repository JSON codecs round-trip upstream, alias, and OpenAI Responses state through node:sqlite', () => withRepo(async repo => {
  await seedKey(repo);
  const upstreamRecord = {
    id: 'up_node',
    kind: 'custom' as const,
    name: 'Node upstream',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-08-05T00:00:00.000Z',
    updatedAt: '2026-08-05T00:00:00.000Z',
    config: { opaque: { value: true } },
    state: { cursor: ['a', 1] },
    optionOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
  };
  const inserted = await repo.upstreams.insert({ upstream: upstreamRecord });
  if (inserted === null) throw new Error('expected upstream fixture insert');
  const storedUpstream = await repo.upstreams.getById(upstreamRecord.id);
  if (storedUpstream === null) throw new Error('expected stored upstream fixture');
  await repo.upstreams.publishModelsRefresh({
    id: 'up_node',
    version: storedUpstream.version,
    revision: 1,
    fetchedAt: 1_786_000_000_000,
    models: [{
      source: 'auto',
      model: {
        id: 'node-model',
        upstreamModelId: 'node-model',
        limits: {},
        kind: 'generation',
        endpoints: { openaiChatCompletions: {} },
        opaqueBlobCompatibilityScope: { bindToUpstream: true },
        options: stubUpstreamOptions({ vendorDialect: 'qwen' }),
      },
    }],
  });
  await repo.modelAliases.insert({
    id: 'alias_node',
    name: 'node-alias',
    kind: 'generation',
    selection: 'first-available',
    displayName: null,
    visibleInModelsList: true,
    targets: [{ target_model_id: 'node-model', rules: { reasoning: { effort: 'high' } } }],
    announcedMetadata: { limits: { max_output_tokens: 4096 } },
    sortOrder: 0,
    createdAt: '2026-08-05T00:00:00.000Z',
    updatedAt: '2026-08-05T00:00:00.000Z',
  });
  await repo.openaiResponsesSnapshots.insert({
    id: 'resp_node',
    apiKeyId: 'key_node',
    itemIds: ['msg-a', 'msg-b'],
    refreshedAt: 1_786_000_000_000,
  });

  const upstream = await repo.upstreams.getById('up_node');
  const cachedModels = await repo.upstreamModels.listByUpstream('up_node');
  assertEquals(upstream?.config, { opaque: { value: true } });
  assertEquals(upstream?.state, { cursor: ['a', 1] });
  assertEquals(cachedModels[0]?.model.id, 'node-model');
  assertEquals(cachedModels[0]?.model.options.vendorDialect, 'qwen');
  assertEquals((await repo.modelAliases.getById('alias_node'))?.announcedMetadata, { limits: { max_output_tokens: 4096 } });
  assertEquals((await repo.openaiResponsesSnapshots.lookup('key_node', 'resp_node', 0))?.itemIds, ['msg-a', 'msg-b']);
}));

test('pluginStorage preserves exact large integers on node:sqlite, retires replaced/deleted files, and uses indexes without temp B-trees', () => withRepo(async (repo, db) => {
  // Exact SQLite integer arithmetic above 10^15 where binding JS numbers as REAL
  // would truncate via json(REAL) %!.15g formatting.
  await repo.pluginStorage.kvSet('plugin.node', 'big-1', String(1_000_000_000_000_000), null, 1000);
  expect(await repo.pluginStorage.kvIncrement('plugin.node', 'big-1', 1, null, 1100)).toBe(1_000_000_000_000_001);

  await repo.pluginStorage.kvSet('plugin.node', 'big-2', String(1_234_567_890_123_456), null, 1000);
  expect(await repo.pluginStorage.kvIncrement('plugin.node', 'big-2', 1, null, 1100)).toBe(1_234_567_890_123_457);

  await repo.pluginStorage.kvSet('plugin.node', 'big-max', String(Number.MAX_SAFE_INTEGER - 1), null, 1000);
  expect(await repo.pluginStorage.kvIncrement('plugin.node', 'big-max', 1, null, 1100)).toBe(Number.MAX_SAFE_INTEGER);

  await repo.pluginStorage.kvSet('plugin.node', 'overflow', JSON.stringify(1e308), null, 1000);
  await expect(repo.pluginStorage.kvIncrement('plugin.node', 'overflow', 1e308, null, 1100)).rejects.toThrow(TypeError);
  expect((await repo.pluginStorage.kvGet('plugin.node', 'overflow', 1100))?.valueJson).toBe(JSON.stringify(1e308));

  expect(await repo.pluginStorage.kvSetIfAbsent('plugin.node', 'lock', '"a"', 2000, 1000)).toEqual({ ok: true, version: 1 });
  expect(await repo.pluginStorage.kvSetIfAbsent('plugin.node', 'lock', '"b"', 5000, 1500)).toEqual({ ok: false });
  expect(await repo.pluginStorage.kvSetIfAbsent('plugin.node', 'lock', '"b"', 5000, 2000)).toEqual({ ok: true, version: 1 });

  expect(await repo.pluginStorage.kvCompareAndSet('plugin.node', 'lock', 99, '"nope"', null, 2500)).toEqual({ ok: false });
  expect(await repo.pluginStorage.kvCompareAndSet('plugin.node', 'lock', 1, '"c"', 6000, 2500)).toEqual({ ok: true, version: 2 });
  expect(await repo.pluginStorage.kvCompareAndSet('plugin.node', 'lock', 2, '"late"', null, 6000)).toEqual({ ok: false });

  await repo.pluginStorage.kvSet('plugin.node', 'p%1/b', '2', null, 1000);
  await repo.pluginStorage.kvSet('plugin.node', 'p%1/a', '1', null, 1000);
  await repo.pluginStorage.kvSet('plugin.node', 'pX1/c', '3', null, 1000);
  await repo.pluginStorage.kvSet('plugin.node', '🚀/one', '4', null, 1000);
  await repo.pluginStorage.kvSet('plugin.node', '🚁/two', '5', null, 1000);
  await repo.pluginStorage.kvSet('plugin.node', 'a\uFFFD/lone', '6', null, 1000);
  expect((await repo.pluginStorage.kvList('plugin.node', { prefix: 'p%1/' }, 1000)).map(e => e.key)).toEqual(['p%1/a', 'p%1/b']);
  expect((await repo.pluginStorage.kvList('plugin.node', { prefix: '🚀' }, 1000)).map(e => e.key)).toEqual(['🚀/one']);
  expect((await repo.pluginStorage.kvList('plugin.node', { prefix: 'a\uD800' }, 1000)).map(e => e.key)).toEqual(['a\uFFFD/lone']);
  expect((await repo.pluginStorage.kvList('plugin.node', { prefix: 'a\uDFFF' }, 1000)).map(e => e.key)).toEqual(['a\uFFFD/lone']);

  await repo.pluginStorage.filePut('plugin.node', {
    key: 'doc.txt',
    storageKey: 'plugins-data/plugin.node/blob-1',
    contentType: 'text/plain; charset=utf-8',
    sizeBytes: 2,
    expiresAt: null,
    updatedAt: 1000,
  });
  await repo.pluginStorage.filePut('plugin.node', {
    key: 'doc.txt',
    storageKey: 'plugins-data/plugin.node/blob-2',
    contentType: 'text/plain; charset=utf-8',
    sizeBytes: 2,
    expiresAt: null,
    updatedAt: 1100,
  });
  expect(await repo.pluginStorage.fileDelete('plugin.node', 'doc.txt', 1200)).toEqual({
    deleted: true,
    storageKey: 'plugins-data/plugin.node/blob-2',
  });
  const retired = await repo.spilledFiles.claimCollectible('node-claim', 2000, 0, 10);
  expect(retired).toEqual([
    'plugins-data/plugin.node/blob-1',
    'plugins-data/plugin.node/blob-2',
  ]);

  const explainProductionQuery = async (runQuery: () => Promise<unknown>): Promise<string> => {
    const captured: Array<{ readonly sql: string; readonly params: readonly SqlBindValue[] }> = [];
    const origPrepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(sql => {
      const stmt = origPrepare(sql);
      return {
        bind(...values: SqlBindValue[]) {
          captured.push({ sql, params: values });
          return stmt.bind(...values);
        },
        first: () => stmt.first(),
        all: () => stmt.all(),
        run: () => stmt.run(),
      };
    });
    try {
      await runQuery();
    } finally {
      spy.mockRestore();
    }
    expect(captured).toHaveLength(1);
    const { sql, params } = captured[0]!;
    const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
    return plan.results.map(r => r.detail).join('\n');
  };

  const listDetails = await explainProductionQuery(() =>
    repo.pluginStorage.kvList('plugin.node', { prefix: 'p%1/', limit: 50 }, 1000));
  expect(listDetails).toMatch(/SEARCH plugin_kv USING INDEX .+ \(plugin_id=\? AND key>\? AND key<\?\)/);
  expect(listDetails).not.toMatch(/TEMP B-TREE/i);

  const kvSweepDetails = await explainProductionQuery(() => repo.pluginStorage.kvDeleteExpired(5000, 500));
  expect(kvSweepDetails).toMatch(/COVERING INDEX idx_plugin_kv_expires_at/);
  expect(kvSweepDetails).not.toMatch(/TEMP B-TREE/i);

  const fileSweepDetails = await explainProductionQuery(() => repo.pluginStorage.fileDeleteExpired(5000, 500));
  expect(fileSweepDetails).toMatch(/COVERING INDEX idx_plugin_files_expires_at/);
  expect(fileSweepDetails).not.toMatch(/TEMP B-TREE/i);
}));

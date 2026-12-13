import { afterEach, expect, test, vi } from 'vitest';

import { sweepExpirations } from '../src/expiration-sweeps.ts';
import type { DumpWriteRecord } from '@floway-dev/gateway-contracts';
import { FileDumpStore, initDumpStore } from '@floway-dev/gateway-dump';
import { initRepo, OPENAI_RESPONSES_REFRESH_GRANULARITY_MS, SqlRepo } from '@floway-dev/gateway-repo';
import type { ApiKey, StoredOpenAIResponsesItem } from '@floway-dev/gateway-repo';
import { createSqliteTestDb, createSqlJsDatabase, migrationSqlByFilename, saveUpstreamForTest, wrapSqlJsDatabase } from '@floway-dev/gateway-repo/testing';
import { initFileStore } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';
import { deriveUpstreamResponsesPrefixHashKey } from '@floway-dev/upstream';

const TEST_POLY_HASH_KEY = deriveUpstreamResponsesPrefixHashKey('expiration-sweeps-test-secret');

afterEach(() => vi.useRealTimers());

const OPENAI_RESPONSES_RETENTION_SECONDS = 24 * 60 * 60;

const key = (now: number): ApiKey => ({
  id: 'key-a',
  userId: 1,
  name: 'Sweep key',
  key: 'raw-sweep-key',
  serverSecret: '55'.repeat(32),
  createdAt: new Date(now).toISOString(),
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
});

const responseItem = (id: string, refreshedAt: number, apiKeyId = 'key-a'): StoredOpenAIResponsesItem => ({
  id,
  apiKeyId,
  payload: { item: { type: 'message', id, role: 'assistant', content: [] } },
  itemHash: `hash-${id}`,
  refreshedAt,
});

const dumpRecord = (id: string, completedAt: number): DumpWriteRecord => ({
  meta: {
    id,
    startedAt: completedAt - 1,
    completedAt,
    method: 'POST',
    path: '/v1/responses',
    status: 200,
    upstream: null,
    model: 'gpt-test',
    inputTokens: null,
    outputTokens: null,
    requestBytes: 0,
    responseBytes: 0,
    durationMs: 1,
    error: null,
  },
  request: {
    method: 'POST',
    path: '/v1/responses',
    headers: [],
    body: { encoding: 'identity', bytes: new Uint8Array(), decodedByteLength: 0 },
  },
  response: { status: 200, headers: [], body: { type: 'none' } },
});

test('one fair driver drains bounded OpenAI Responses and dump backlogs', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  const files = new MemoryFileStore();
  initFileStore(files);
  const dumps = new FileDumpStore(db, files);
  initDumpStore(dumps);
  await repo.apiKeys.save({ ...key(now), dumpRetentionSeconds: 7200 });
  await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: 2 * OPENAI_RESPONSES_RETENTION_SECONDS });

  const openaiResponsesExpiredAt = now - 2 * OPENAI_RESPONSES_REFRESH_GRANULARITY_MS - 1;
  const dumpExpiredAt = now - 3600_000 - 1;
  await repo.openaiResponsesItems.insertMany(
    Array.from({ length: 150 }, (_, index) => responseItem(`msg-expired-${index}`, openaiResponsesExpiredAt)),
    0,
    TEST_POLY_HASH_KEY,
  );
  await repo.openaiResponsesItems.insertMany([responseItem('msg-current', now)], 0, TEST_POLY_HASH_KEY);
  for (let index = 0; index < 150; index += 1) {
    await dumps.put('key-a', dumpRecord(`01K00000000000000000${String(index).padStart(4, '0')}`, dumpExpiredAt));
  }
  await dumps.put('key-a', dumpRecord('01K00000000000000000LIVE', now));
  await repo.apiKeys.update('key-a', { dumpRetentionSeconds: 3600 });
  await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: OPENAI_RESPONSES_RETENTION_SECONDS });

  await sweepExpirations(now);

  expect((await db.prepare("SELECT COUNT(*) AS count FROM responses_items WHERE id LIKE 'msg-expired-%'").first<{ count: number }>())?.count).toBe(50);
  expect((await db.prepare('SELECT COUNT(*) AS count FROM dump_records WHERE created_at < ?').bind(now).first<{ count: number }>())?.count).toBe(100);
  await sweepExpirations(now + 60_000);

  expect((await db.prepare("SELECT COUNT(*) AS count FROM responses_items WHERE id LIKE 'msg-expired-%'").first<{ count: number }>())?.count).toBe(0);
  expect((await db.prepare('SELECT COUNT(*) AS count FROM dump_records WHERE created_at < ?').bind(now).first<{ count: number }>())?.count).toBe(50);
  await sweepExpirations(now + 120_000);

  expect((await db.prepare('SELECT COUNT(*) AS count FROM dump_records WHERE created_at < ?').bind(now).first<{ count: number }>())?.count).toBe(0);
  expect(await repo.openaiResponsesItems.lookupMany('key-a', ['msg-current'], 0)).toHaveLength(1);
  expect((await dumps.list('key-a', { limit: 10 })).map(row => row.id)).toEqual(['01K00000000000000000LIVE']);
});

test('a partial hot key yields the current tick to another due key', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  initFileStore(new MemoryFileStore());
  await repo.apiKeys.save({ ...key(now), id: 'a-hot', key: 'raw-a-hot', serverSecret: '77'.repeat(32) });
  await repo.apiKeys.save({ ...key(now), id: 'b-small', key: 'raw-b-small', serverSecret: '88'.repeat(32) });
  await repo.clientSettings.save('key', 'a-hot', { openaiResponsesRetentionSeconds: 2 * OPENAI_RESPONSES_RETENTION_SECONDS });
  await repo.clientSettings.save('key', 'b-small', { openaiResponsesRetentionSeconds: 2 * OPENAI_RESPONSES_RETENTION_SECONDS });
  const expiredAt = now - 2 * OPENAI_RESPONSES_REFRESH_GRANULARITY_MS - 1;
  await repo.openaiResponsesItems.insertMany(
    Array.from({ length: 450 }, (_, index) => responseItem(`msg-hot-${index}`, expiredAt, 'a-hot')),
    0,
    TEST_POLY_HASH_KEY,
  );
  await repo.openaiResponsesItems.insertMany([responseItem('msg-small', expiredAt, 'b-small')], 0, TEST_POLY_HASH_KEY);
  await repo.clientSettings.save('key', 'a-hot', { openaiResponsesRetentionSeconds: OPENAI_RESPONSES_RETENTION_SECONDS });
  await repo.clientSettings.save('key', 'b-small', { openaiResponsesRetentionSeconds: OPENAI_RESPONSES_RETENTION_SECONDS });

  await sweepExpirations(now);

  expect((await db.prepare("SELECT COUNT(*) AS count FROM responses_items WHERE api_key_id = 'a-hot'").first<{ count: number }>())?.count).toBe(350);
  expect((await db.prepare("SELECT COUNT(*) AS count FROM responses_items WHERE api_key_id = 'b-small'").first<{ count: number }>())?.count).toBe(0);
});

test('a concurrent schedule wins over stale completion', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  await repo.expirationSweeps.schedule('responses', 'key-race', 0);
  const claim = await repo.expirationSweeps.claim('claim-race', 10, 0);
  if (claim === null) throw new Error('expected expiration claim');

  await repo.expirationSweeps.schedule('responses', 'key-race', 0);
  await repo.expirationSweeps.complete('claim-race', claim.revision, { kind: 'drained', nextDueAt: 10_000 });

  const row = await db.prepare(
    "SELECT due_at, claim_token FROM expiration_sweeps WHERE domain = 'responses' AND key_id = 'key-race'",
  ).first<{ due_at: number; claim_token: string | null }>();
  expect(row).toEqual({ due_at: 0, claim_token: null });
});

test('bounded cleanup backfill tracks rows whose API key was hard-deleted', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  const raw = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0082_expiration_sweep_integrity.sql') break;
      raw.run(sql);
    }
    raw.run(
      `INSERT INTO api_keys
       (id, user_id, name, key, created_at, upstream_ids, deleted_at, dump_retention_seconds, server_secret, responses_retention_seconds)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['key-a', 1, 'Sweep key', 'raw-sweep-key', new Date(now).toISOString(), null, null, 3600, '55'.repeat(32), OPENAI_RESPONSES_RETENTION_SECONDS],
    );
    const db = wrapSqlJsDatabase(raw);
    const recordId = '01K00000000000000000ORPH';
    const fileKey = `dumps/v1/key-a/1970010100/${recordId}.req.gz`;
    await db.prepare(
      `INSERT INTO dump_records
       (key_id, id, created_at, upstream_id, meta_json, request_headers_json, response_headers_json, request_body_descriptor, response_body_descriptor)
       VALUES ('key-a', ?, 1, NULL, '{}', '[]', NULL, ?, NULL)`,
    ).bind(recordId, JSON.stringify({ key: fileKey, type: 'bytes' })).run();
    await db.prepare("DELETE FROM api_keys WHERE id = 'key-a'").run();
    await db.prepare("DELETE FROM expiration_sweeps WHERE key_id = 'key-a'").run();
    await db.prepare('DELETE FROM spilled_files WHERE file_key = ?').bind(fileKey).run();
    // Run 0082 and every migration after it so the backfill SQL finds the
    // columns later migrations added (e.g. the upstream body descriptor from
    // 0089). The orphan row was seeded before the validate trigger existed.
    let started = false;
    for (const [filename, sql] of migrationSqlByFilename) {
      if (!started) {
        if (filename === '0082_expiration_sweep_integrity.sql') started = true;
        else continue;
      }
      raw.run(sql);
    }

    const repo = new SqlRepo(db);
    await repo.expirationSweeps.backfillCleanupTracking(500);
    expect(await db.prepare(
      "SELECT due_at FROM expiration_sweeps WHERE domain = 'dumps' AND key_id = 'key-a'",
    ).first<{ due_at: number }>()).toEqual({ due_at: 0 });
    expect(await db.prepare(
      'SELECT owner_kind, owner_key, state FROM spilled_files WHERE file_key = ?',
    ).bind(fileKey).first()).toEqual({
      owner_kind: 'dump-request',
      owner_key: JSON.stringify(['key-a', recordId]),
      state: 'owned',
    });
  } finally {
    raw.close();
  }
});

test('global and user retention reductions schedule and drain inherited API key items', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  initFileStore(new MemoryFileStore());
  await repo.apiKeys.save({ ...key(now), id: 'key-inherit', key: 'raw-inherit', serverSecret: '66'.repeat(32) });
  await repo.apiKeys.save({ ...key(now), id: 'key-override', key: 'raw-override', serverSecret: '99'.repeat(32) });

  await repo.clientSettings.save('global', 'global', { openaiResponsesRetentionSeconds: 7 * OPENAI_RESPONSES_RETENTION_SECONDS });
  await repo.clientSettings.save('key', 'key-override', { openaiResponsesRetentionSeconds: 7 * OPENAI_RESPONSES_RETENTION_SECONDS });

  const twoDaysOld = now - 2 * OPENAI_RESPONSES_REFRESH_GRANULARITY_MS - 1;
  await repo.openaiResponsesItems.insertMany([
    responseItem('msg-inherit', twoDaysOld, 'key-inherit'),
    responseItem('msg-override', twoDaysOld, 'key-override'),
  ], 0, TEST_POLY_HASH_KEY);

  await repo.clientSettings.save('global', 'global', { openaiResponsesRetentionSeconds: OPENAI_RESPONSES_RETENTION_SECONDS });
  await sweepExpirations(now);

  expect(await repo.openaiResponsesItems.lookupMany('key-inherit', ['msg-inherit'], 0)).toEqual([]);
  expect(await repo.openaiResponsesItems.lookupMany('key-override', ['msg-override'], 0)).toHaveLength(1);

  await repo.clientSettings.save('key', 'key-override', {});
  await sweepExpirations(now + 60_000);
  expect(await repo.openaiResponsesItems.lookupMany('key-override', ['msg-override'], 0)).toEqual([]);
});

test('responses_upstream_links schedules expiration sweeps, drains by expires_at, and triggers immediate sweep on retention=0 or soft-delete for link-only keys', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  initFileStore(new MemoryFileStore());

  await repo.apiKeys.save({ ...key(now), id: 'key-links-a', key: 'raw-links-a', serverSecret: '11'.repeat(32) });
  await repo.apiKeys.save({ ...key(now), id: 'key-links-b', key: 'raw-links-b', serverSecret: '22'.repeat(32) });
  await repo.clientSettings.save('key', 'key-links-a', { openaiResponsesRetentionSeconds: 7 * OPENAI_RESPONSES_RETENTION_SECONDS });
  await repo.clientSettings.save('key', 'key-links-b', { openaiResponsesRetentionSeconds: 7 * OPENAI_RESPONSES_RETENTION_SECONDS });
  await saveUpstreamForTest(repo.upstreams, {
    id: 'up-links',
    kind: 'custom',
    name: 'Upstream Links',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    config: {
      baseUrl: 'https://links.example.com',
      apiKey: '',
      endpoints: { openaiResponses: {} },
      ingressHeadersRules: [],
      modelsFetch: { enabled: false, authStyle: 'bearer' },
      openaiResponsesRetentionSeconds: 3600,
    },
    state: {},
    optionOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [{ id: 'direct_fetch' }],
    modelPrefix: null,
    hue: 180,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  });

  await repo.responsesUpstreamLinks.upsert({
    apiKeyId: 'key-links-a',
    downstreamResponseId: 'resp-soon',
    upstreamId: 'up-links',
    upstreamSessionKey: 'v2:session',
    upstreamModelId: 'gpt-test',
    upstreamResponseId: 'up-resp-soon',
    parentDownstreamResponseId: null,
    expiresAt: now + 10_000,
    createdAt: now,
  });
  await repo.responsesUpstreamLinks.upsert({
    apiKeyId: 'key-links-a',
    downstreamResponseId: 'resp-later',
    upstreamId: 'up-links',
    upstreamSessionKey: 'v2:session',
    upstreamModelId: 'gpt-test',
    upstreamResponseId: 'up-resp-later',
    parentDownstreamResponseId: null,
    expiresAt: now + 50_000,
    createdAt: now,
  });
  await repo.responsesUpstreamLinks.upsert({
    apiKeyId: 'key-links-b',
    downstreamResponseId: 'resp-b',
    upstreamId: 'up-links',
    upstreamSessionKey: 'v2:session',
    upstreamModelId: 'gpt-test',
    upstreamResponseId: 'up-resp-b',
    parentDownstreamResponseId: null,
    expiresAt: now + 90_000,
    createdAt: now,
  });

  // Insert trigger schedules key-links-a at earliest expires_at + 1.
  expect(await db.prepare(
    "SELECT due_at FROM expiration_sweeps WHERE domain = 'responses' AND key_id = 'key-links-a'",
  ).first<{ due_at: number }>()).toEqual({ due_at: now + 10_001 });

  // Sweeping at now + 10_001 drains resp-soon and reschedules from resp-later's expires_at + 1.
  await sweepExpirations(now + 10_001);
  expect(await repo.responsesUpstreamLinks.lookup('key-links-a', 'resp-soon', 0)).toBeNull();
  expect(await repo.responsesUpstreamLinks.lookup('key-links-a', 'resp-later', 0)).not.toBeNull();
  expect(await db.prepare(
    "SELECT due_at FROM expiration_sweeps WHERE domain = 'responses' AND key_id = 'key-links-a'",
  ).first<{ due_at: number }>()).toEqual({ due_at: now + 50_001 });

  // Lowering retention to 0 on a link-only key triggers due_at = 0 immediately.
  await repo.clientSettings.save('key', 'key-links-a', { openaiResponsesRetentionSeconds: 0 });
  expect(await db.prepare(
    "SELECT due_at FROM expiration_sweeps WHERE domain = 'responses' AND key_id = 'key-links-a'",
  ).first<{ due_at: number }>()).toEqual({ due_at: 0 });
  await sweepExpirations(now + 10_002);
  expect(await repo.responsesUpstreamLinks.lookup('key-links-a', 'resp-later', 0)).toBeNull();

  // Soft-deleting a link-only key triggers due_at = 0 immediately.
  await repo.apiKeys.softDelete('key-links-b');
  expect(await db.prepare(
    "SELECT due_at FROM expiration_sweeps WHERE domain = 'responses' AND key_id = 'key-links-b'",
  ).first<{ due_at: number }>()).toEqual({ due_at: 0 });
  await sweepExpirations(now + 10_003);
  expect(await repo.responsesUpstreamLinks.lookup('key-links-b', 'resp-b', 0)).toBeNull();
});

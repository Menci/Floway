import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../../src/sql.ts';
import type { Repo } from '../../src/types.ts';
import { InMemoryRepo } from '../memory.ts';
import {
  createSqlJsDatabase,
  createSqliteTestDb,
  migrationSqlByFilename,
  wrapSqlJsDatabase,
} from '../test-sqlite.ts';

const runContractSuite = (label: string, createRepo: () => Promise<Repo>) => {
  describe(`UpstreamResponsesStateRepo (${label})`, () => {
    test('lookupLongestPrefix returns the first unexpired candidate in descending order and isolates by upstream and api key', async () => {
      const repo = await createRepo();
      const store = repo.upstreamResponsesState;

      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h1',
        responseId: 'resp_1',
        parentPrefixHash: null,
        expiresAt: 10_000,
      });
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h2',
        responseId: 'resp_2',
        parentPrefixHash: 'h1',
        expiresAt: 20_000,
      });
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h3_expired',
        responseId: 'resp_3',
        parentPrefixHash: 'h2',
        expiresAt: 5_000,
      });
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_2',
        prefixHash: 'h2',
        responseId: 'resp_other_key',
        parentPrefixHash: null,
        expiresAt: 30_000,
      });
      await store.upsert({
        upstreamId: 'up_b',
        apiKeyId: 'key_1',
        prefixHash: 'h2',
        responseId: 'resp_other_upstream',
        parentPrefixHash: null,
        expiresAt: 30_000,
      });

      expect(await store.lookupLongestPrefix('up_a', 'key_1', [], 6_000)).toBeNull();
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['h4_miss', 'h3_expired', 'h2', 'h1'], 6_000)).toEqual({
        prefixHash: 'h2',
        responseId: 'resp_2',
        expiresAt: 20_000,
      });
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['h2', 'h1'], 20_000)).toBeNull();
      expect(await store.lookupLongestPrefix('up_a', 'key_2', ['h2'], 6_000)).toEqual({
        prefixHash: 'h2',
        responseId: 'resp_other_key',
        expiresAt: 30_000,
      });
      expect(await store.lookupLongestPrefix('up_b', 'key_1', ['h2'], 6_000)).toEqual({
        prefixHash: 'h2',
        responseId: 'resp_other_upstream',
        expiresAt: 30_000,
      });
    });

    test('upsert updates on conflict only when excluded expiresAt >= existing', async () => {
      const repo = await createRepo();
      const store = repo.upstreamResponsesState;

      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h1',
        responseId: 'resp_old',
        parentPrefixHash: null,
        expiresAt: 20_000,
      });
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h1',
        responseId: 'resp_stale',
        parentPrefixHash: 'p_stale',
        expiresAt: 15_000,
      });
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['h1'], 1_000)).toEqual({
        prefixHash: 'h1',
        responseId: 'resp_old',
        expiresAt: 20_000,
      });

      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h1',
        responseId: 'resp_new',
        parentPrefixHash: null,
        expiresAt: 25_000,
      });
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['h1'], 1_000)).toEqual({
        prefixHash: 'h1',
        responseId: 'resp_new',
        expiresAt: 25_000,
      });
    });

    test('deleteAncestors cascades up parent_prefix_hash while keeping sibling branches and other scopes intact', async () => {
      const repo = await createRepo();
      const store = repo.upstreamResponsesState;

      for (const row of [
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h1', responseId: 'r1', parentPrefixHash: null, expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h2', responseId: 'r2', parentPrefixHash: 'h1', expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h3', responseId: 'r3', parentPrefixHash: 'h2', expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h4', responseId: 'r4', parentPrefixHash: 'h3', expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h_sib', responseId: 'rsib', parentPrefixHash: 'h1', expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_2', prefixHash: 'h1', responseId: 'r_other', parentPrefixHash: null, expiresAt: 50_000 },
      ]) {
        await store.upsert(row);
      }

      const deleted = await store.deleteAncestors('up_a', 'key_1', 'h4');
      expect(deleted).toBe(4);
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['h4', 'h3', 'h2', 'h1'], 1_000)).toBeNull();
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['h_sib'], 1_000)).toEqual({
        prefixHash: 'h_sib',
        responseId: 'rsib',
        expiresAt: 50_000,
      });
      expect(await store.lookupLongestPrefix('up_a', 'key_2', ['h1'], 1_000)).toEqual({
        prefixHash: 'h1',
        responseId: 'r_other',
        expiresAt: 50_000,
      });
    });

    test('deleteByResponseId removes matching response ID rows while preserving other entries and scopes', async () => {
      const repo = await createRepo();
      const store = repo.upstreamResponsesState;

      for (const row of [
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h1', responseId: 'r1', parentPrefixHash: null, expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h2', responseId: 'r2', parentPrefixHash: 'h1', expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h_sib', responseId: 'r_sib', parentPrefixHash: null, expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_2', prefixHash: 'h2', responseId: 'r2', parentPrefixHash: null, expiresAt: 50_000 },
      ]) {
        await store.upsert(row);
      }

      expect(await store.deleteByResponseId('up_a', 'key_1', 'r2')).toBe(1);
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['h2'], 1_000)).toBeNull();
      expect((await store.lookupLongestPrefix('up_a', 'key_1', ['h1'], 1_000))?.responseId).toBe('r1');
      expect((await store.lookupLongestPrefix('up_a', 'key_1', ['h_sib'], 1_000))?.responseId).toBe('r_sib');
      expect((await store.lookupLongestPrefix('up_a', 'key_2', ['h2'], 1_000))?.responseId).toBe('r2');
    });

    test('deleteExpiredBatch drains expired rows oldest-first while keeping live rows intact', async () => {
      const repo = await createRepo();
      const store = repo.upstreamResponsesState;

      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'exp_1',
        responseId: 'r_e1',
        parentPrefixHash: null,
        expiresAt: 1_000,
      });
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'exp_2',
        responseId: 'r_e2',
        parentPrefixHash: null,
        expiresAt: 2_000,
      });
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'live',
        responseId: 'r_live',
        parentPrefixHash: null,
        expiresAt: 10_000,
      });

      expect(await store.deleteExpiredBatch(2_000, 1)).toBe(1);
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['exp_1'], 0)).toBeNull();
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['exp_2'], 0)).not.toBeNull();

      expect(await store.deleteExpiredBatch(2_000, 10)).toBe(1);
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['exp_2'], 0)).toBeNull();
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['live'], 2_000)).toEqual({
        prefixHash: 'live',
        responseId: 'r_live',
        expiresAt: 10_000,
      });
    });
  });
};

runContractSuite('SQLite', async () => new SqlRepo(await createSqliteTestDb()));
runContractSuite('InMemory', async () => new InMemoryRepo());

test('migration 0110 backfills custom upstream configs with openaiResponsesRetentionSeconds: 0', async () => {
  const rawDb = await createSqlJsDatabase();
  const targetFilename = '0110_upstream_responses_state.sql';
  const before = migrationSqlByFilename.filter(([name]) => name < targetFilename);
  const migration0110 = migrationSqlByFilename.find(([name]) => name === targetFilename);
  if (migration0110 === undefined) throw new Error(`Missing migration ${targetFilename}`);

  for (const [, sql] of before) rawDb.run(sql);

  rawDb.run(
    `INSERT INTO upstreams (
       id, kind, name, enabled, sort_order, created_at, updated_at, config_json, hue
     ) VALUES (
       'up_legacy_custom', 'custom', 'Legacy Custom', 1, 0,
       '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
       '{"baseUrl":"https://api.example.com","apiKey":"sk-x","endpoints":{"openaiResponses":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
       180
     )`,
  );

  rawDb.run(migration0110[1]);

  const repo = new SqlRepo(wrapSqlJsDatabase(rawDb));
  const stored = await repo.upstreams.getById('up_legacy_custom');
  expect(stored?.config).toMatchObject({
    baseUrl: 'https://api.example.com',
    openaiResponsesRetentionSeconds: 0,
  });
});

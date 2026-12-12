import { describe, expect, test } from 'vitest';

import { InMemoryRepo } from './memory.ts';
import {
  createSqlJsDatabase,
  createSqliteTestDb,
  migrationSqlByFilename,
  wrapSqlJsDatabase,
} from './test-sqlite.ts';
import { saveUpstreamForTest } from './upstreams.ts';
import { initRepo } from '../../src/repo/index.ts';
import { SqlRepo } from '../../src/repo/sql.ts';
import type { ApiKey, Repo } from '../../src/repo/types.ts';
import { sweepUpstreamResponsesState } from '../../src/scheduled/upstream-responses-state.ts';
import { buildCustomUpstreamRecord } from '../test-utils/app.ts';

const seedUpstream = async (repo: Repo, id: string): Promise<number> => {
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id }));
  return (await repo.upstreams.getById(id))!.version;
};

const makeApiKeyRecord = (id: string, userId: number, secretHexByte: string): ApiKey => ({
  id,
  name: id,
  key: `raw_${id}`,
  serverSecret: secretHexByte.repeat(32),
  userId,
  upstreamIds: null,
  randomizeUpstreams: false,
  dumpRetentionSeconds: null,
  openaiResponsesRetentionSeconds: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
});

const runContractSuite = (label: string, createRepo: () => Promise<Repo>) => {
  describe(`UpstreamResponsesStateRepo (${label})`, () => {
    test('lookupLongestPrefix returns the first unexpired candidate in descending order and isolates by upstream and api key', async () => {
      const repo = await createRepo();
      const vA = await seedUpstream(repo, 'up_a');
      const vB = await seedUpstream(repo, 'up_b');
      const store = repo.upstreamResponsesState;

      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h1',
        responseId: 'resp_1',
        parentPrefixHash: null,
        expiresAt: 10_000,
      }, vA);
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h2',
        responseId: 'resp_2',
        parentPrefixHash: 'h1',
        expiresAt: 20_000,
      }, vA);
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h3_expired',
        responseId: 'resp_3',
        parentPrefixHash: 'h2',
        expiresAt: 5_000,
      }, vA);
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_2',
        prefixHash: 'h2',
        responseId: 'resp_other_key',
        parentPrefixHash: null,
        expiresAt: 30_000,
      }, vA);
      await store.upsert({
        upstreamId: 'up_b',
        apiKeyId: 'key_1',
        prefixHash: 'h2',
        responseId: 'resp_other_upstream',
        parentPrefixHash: null,
        expiresAt: 30_000,
      }, vB);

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

    test('upsert checks upstream version and updates on conflict only when excluded expiresAt >= existing', async () => {
      const repo = await createRepo();
      const vA = await seedUpstream(repo, 'up_a');
      const store = repo.upstreamResponsesState;

      // Missing upstream or mismatched version must not insert stale/orphan rows.
      await store.upsert({
        upstreamId: 'up_missing',
        apiKeyId: 'key_1',
        prefixHash: 'h_missing',
        responseId: 'resp_missing',
        parentPrefixHash: null,
        expiresAt: 20_000,
      }, 1);
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h_stale_ver',
        responseId: 'resp_stale_ver',
        parentPrefixHash: null,
        expiresAt: 20_000,
      }, vA + 1);
      expect(await store.lookupLongestPrefix('up_missing', 'key_1', ['h_missing'], 1_000)).toBeNull();
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['h_stale_ver'], 1_000)).toBeNull();

      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h1',
        responseId: 'resp_old',
        parentPrefixHash: null,
        expiresAt: 20_000,
      }, vA);
      await store.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'h1',
        responseId: 'resp_stale',
        parentPrefixHash: 'p_stale',
        expiresAt: 15_000,
      }, vA);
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
      }, vA);
      expect(await store.lookupLongestPrefix('up_a', 'key_1', ['h1'], 1_000)).toEqual({
        prefixHash: 'h1',
        responseId: 'resp_new',
        expiresAt: 25_000,
      });
    });

    test('deleteAncestors cascades up parent_prefix_hash while keeping sibling branches and other scopes intact', async () => {
      const repo = await createRepo();
      const vA = await seedUpstream(repo, 'up_a');
      const store = repo.upstreamResponsesState;

      for (const row of [
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h1', responseId: 'r1', parentPrefixHash: null, expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h2', responseId: 'r2', parentPrefixHash: 'h1', expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h3', responseId: 'r3', parentPrefixHash: 'h2', expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h4', responseId: 'r4', parentPrefixHash: 'h3', expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_1', prefixHash: 'h_sib', responseId: 'rsib', parentPrefixHash: 'h1', expiresAt: 50_000 },
        { upstreamId: 'up_a', apiKeyId: 'key_2', prefixHash: 'h1', responseId: 'r_other', parentPrefixHash: null, expiresAt: 50_000 },
      ]) {
        await store.upsert(row, vA);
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

    test('upstream config/flag/manualModels updates, upstream deletion, and API key soft-delete purge state while metadata-only edits preserve it', async () => {
      const repo = await createRepo();
      const upstream = buildCustomUpstreamRecord({
        id: 'up_stateful',
        config: {
          baseUrl: 'https://custom.example.com',
          apiKey: 'sk-a',
          endpoints: { openaiResponses: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: false, authStyle: 'bearer' },
          openaiResponsesRetentionSeconds: 3600,
        },
      });
      await saveUpstreamForTest(repo.upstreams, upstream);
      await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id: 'up_other' }));
      const savedMain = (await repo.upstreams.getById('up_stateful'))!;
      const savedOther = (await repo.upstreams.getById('up_other'))!;

      await repo.upstreamResponsesState.upsert({
        upstreamId: 'up_stateful',
        apiKeyId: 'key_1',
        prefixHash: 'h1',
        responseId: 'resp_1',
        parentPrefixHash: null,
        expiresAt: 99_000,
      }, savedMain.version);
      await repo.upstreamResponsesState.upsert({
        upstreamId: 'up_other',
        apiKeyId: 'key_1',
        prefixHash: 'h_other',
        responseId: 'resp_other',
        parentPrefixHash: null,
        expiresAt: 99_000,
      }, savedOther.version);

      // Renaming keeps state intact.
      const stored1 = (await repo.upstreams.getById('up_stateful'))!;
      const renamed = await repo.upstreams.replace({
        previous: stored1,
        upstream: { ...stored1, name: 'Renamed' },
      });
      expect(renamed).not.toBeNull();
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_stateful', 'key_1', ['h1'], 1_000)).not.toBeNull();

      // Config edit purges state for that upstream only.
      const stored2 = (await repo.upstreams.getById('up_stateful'))!;
      const updatedConfig = (await repo.upstreams.replace({
        previous: stored2,
        upstream: {
          ...stored2,
          config: { ...(stored2.config as Record<string, unknown>), apiKey: 'sk-b' },
        },
      }))!;
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_stateful', 'key_1', ['h1'], 1_000)).toBeNull();
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_other', 'key_1', ['h_other'], 1_000)).not.toBeNull();

      // Manual model edit purges state for that upstream only.
      await repo.upstreamResponsesState.upsert({
        upstreamId: 'up_stateful',
        apiKeyId: 'key_1',
        prefixHash: 'h_manual',
        responseId: 'resp_manual',
        parentPrefixHash: null,
        expiresAt: 99_000,
      }, updatedConfig.version);
      const updatedManual = (await repo.upstreams.replace({
        previous: updatedConfig,
        upstream: updatedConfig,
        manualModels: [{
          upstreamModelId: 'gpt-5',
          publicModelId: 'gpt-5',
          kind: 'chat',
          endpoints: { openaiResponses: {} },
          flagOverrides: { 'openai-responses-store-false': true },
        }],
      }))!;
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_stateful', 'key_1', ['h_manual'], 1_000)).toBeNull();

      // API key softDelete and softDeleteByUserId purge state for those keys only.
      await repo.apiKeys.save(makeApiKeyRecord('key_single', 1, '01'));
      await repo.apiKeys.save(makeApiKeyRecord('key_user2', 2, '02'));
      await repo.apiKeys.save(makeApiKeyRecord('key_keep', 1, '03'));

      for (const apiKeyId of ['key_single', 'key_user2', 'key_keep']) {
        await repo.upstreamResponsesState.upsert({
          upstreamId: 'up_stateful',
          apiKeyId,
          prefixHash: `h_${apiKeyId}`,
          responseId: `resp_${apiKeyId}`,
          parentPrefixHash: null,
          expiresAt: 99_000,
        }, updatedManual.version);
      }

      expect(await repo.apiKeys.softDelete('key_single')).toBe(true);
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_stateful', 'key_single', ['h_key_single'], 1_000)).toBeNull();
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_stateful', 'key_keep', ['h_key_keep'], 1_000)).not.toBeNull();

      expect(await repo.apiKeys.softDeleteByUserId(2)).toBe(1);
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_stateful', 'key_user2', ['h_key_user2'], 1_000)).toBeNull();
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_stateful', 'key_keep', ['h_key_keep'], 1_000)).not.toBeNull();

      // Upstream delete purges remaining state for that upstream while keeping other upstreams intact.
      expect(await repo.upstreams.delete('up_stateful')).toBe(true);
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_stateful', 'key_keep', ['h_key_keep'], 1_000)).toBeNull();
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_other', 'key_1', ['h_other'], 1_000)).not.toBeNull();
    });

    test('deleteExpiredBatch and sweepUpstreamResponsesState drain expired rows while keeping live rows', async () => {
      const repo = await createRepo();
      initRepo(repo);
      const vA = await seedUpstream(repo, 'up_a');

      await repo.upstreamResponsesState.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'exp_1',
        responseId: 'r_e1',
        parentPrefixHash: null,
        expiresAt: 1_000,
      }, vA);
      await repo.upstreamResponsesState.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'exp_2',
        responseId: 'r_e2',
        parentPrefixHash: null,
        expiresAt: 2_000,
      }, vA);
      await repo.upstreamResponsesState.upsert({
        upstreamId: 'up_a',
        apiKeyId: 'key_1',
        prefixHash: 'live',
        responseId: 'r_live',
        parentPrefixHash: null,
        expiresAt: 10_000,
      }, vA);

      expect(await repo.upstreamResponsesState.deleteExpiredBatch(2_000, 1)).toBe(1);
      expect(await sweepUpstreamResponsesState(2_000)).toBe(1);
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_a', 'key_1', ['exp_1', 'exp_2'], 0)).toBeNull();
      expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_a', 'key_1', ['live'], 2_000)).toEqual({
        prefixHash: 'live',
        responseId: 'r_live',
        expiresAt: 10_000,
      });
    });
  });
};

runContractSuite('SQLite', async () => new SqlRepo(await createSqliteTestDb()));
runContractSuite('InMemory', async () => new InMemoryRepo());

test('migration 0107 backfills custom upstream configs with openaiResponsesRetentionSeconds: 0', async () => {
  const rawDb = await createSqlJsDatabase();
  const targetFilename = '0107_upstream_responses_state.sql';
  const before = migrationSqlByFilename.filter(([name]) => name < targetFilename);
  const migration0107 = migrationSqlByFilename.find(([name]) => name === targetFilename);
  if (migration0107 === undefined) throw new Error(`Missing migration ${targetFilename}`);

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

  rawDb.run(migration0107[1]);

  const repo = new SqlRepo(wrapSqlJsDatabase(rawDb));
  const stored = await repo.upstreams.getById('up_legacy_custom');
  expect(stored?.config).toMatchObject({
    baseUrl: 'https://api.example.com',
    openaiResponsesRetentionSeconds: 0,
  });
});

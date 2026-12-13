import { describe, expect, test } from 'vitest';

import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';
import { saveUpstreamForTest } from './upstreams.ts';
import { SqlRepo } from '../src/sql.ts';
import type {
  ApiKey,
  Repo,
  StoredResponsesUpstreamLink,
} from '../src/types.ts';
import type { UpstreamRecord } from '@floway-dev/upstream';

const makeApiKey = (id: string, overrides: Partial<ApiKey> = {}): ApiKey => ({
  id,
  userId: 1,
  name: `Key ${id}`,
  key: `raw-${id}`,
  serverSecret: (id.charCodeAt(id.length - 1).toString(16).padStart(2, '0')).repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: null,
  ...overrides,
});

const makeUpstream = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Upstream ${id}`,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {
    baseUrl: `https://${id}.example.com`,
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
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const link = (overrides: Partial<StoredResponsesUpstreamLink> = {}): StoredResponsesUpstreamLink => ({
  apiKeyId: 'key_1',
  downstreamResponseId: 'resp_down_1',
  upstreamId: 'up_a',
  upstreamSessionKey: 'v2:session-a',
  upstreamModelId: 'gpt-5-wire',
  upstreamResponseId: 'resp_up_1',
  parentDownstreamResponseId: null,
  expiresAt: 20_000,
  createdAt: 1_000,
  ...overrides,
});

const seedFixtures = async (repo: Repo): Promise<void> => {
  await repo.apiKeys.save(makeApiKey('key_1'));
  await repo.apiKeys.save(makeApiKey('key_2'));
  await repo.clientSettings.save('key', 'key_1', { openaiResponsesRetentionSeconds: 86400 });
  await repo.clientSettings.save('key', 'key_2', { openaiResponsesRetentionSeconds: 86400 });
  await saveUpstreamForTest(repo.upstreams, makeUpstream('up_a'));
  await saveUpstreamForTest(repo.upstreams, makeUpstream('up_b'));
};

const runContractSuite = (label: string, createRepo: () => Promise<Repo>) => {
  describe(`ResponsesUpstreamLinksRepo (${label})`, () => {
    test('upsert and lookup enforce API key scoping, strict expiry boundary, and monotonic expiresAt', async () => {
      const repo = await createRepo();
      await seedFixtures(repo);
      const store = repo.responsesUpstreamLinks;

      const rec1 = link({
        apiKeyId: 'key_1',
        downstreamResponseId: 'resp_1',
        upstreamResponseId: 'up_resp_1',
        expiresAt: 20_000,
      });
      await store.upsert(rec1);
      await store.upsert(link({
        apiKeyId: 'key_2',
        downstreamResponseId: 'resp_1',
        upstreamResponseId: 'up_resp_other_key',
        expiresAt: 30_000,
      }));

      expect(await store.lookup('key_1', 'resp_1', 19_999)).toEqual(rec1);
      expect(await store.lookup('key_1', 'resp_1', 20_000)).toBeNull();
      expect((await store.lookup('key_2', 'resp_1', 25_000))?.upstreamResponseId).toBe('up_resp_other_key');

      // Stale overwrite with older expiresAt is ignored.
      await store.upsert({
        ...rec1,
        upstreamResponseId: 'up_resp_stale',
        expiresAt: 15_000,
      });
      expect((await store.lookup('key_1', 'resp_1', 1_000))?.upstreamResponseId).toBe('up_resp_1');

      // Newer expiresAt overwrites cleanly.
      await store.upsert({
        ...rec1,
        upstreamResponseId: 'up_resp_new',
        expiresAt: 25_000,
      });
      expect((await store.lookup('key_1', 'resp_1', 1_000))?.upstreamResponseId).toBe('up_resp_new');

      expect(await store.delete('key_1', 'resp_1')).toBe(true);
      expect(await store.delete('key_1', 'resp_1')).toBe(false);
      expect(await store.lookup('key_1', 'resp_1', 0)).toBeNull();
    });

    test('deleteAncestors walks parent chains on the same upstream while preserving sibling branches and other scopes', async () => {
      const repo = await createRepo();
      await seedFixtures(repo);
      const store = repo.responsesUpstreamLinks;

      await store.upsert(link({
        downstreamResponseId: 'd1',
        upstreamId: 'up_a',
        upstreamResponseId: 'u1',
        parentDownstreamResponseId: null,
      }));
      await store.upsert(link({
        downstreamResponseId: 'd2',
        upstreamId: 'up_a',
        upstreamResponseId: 'u2',
        parentDownstreamResponseId: 'd1',
      }));
      await store.upsert(link({
        downstreamResponseId: 'd3',
        upstreamId: 'up_a',
        upstreamResponseId: 'u3',
        parentDownstreamResponseId: 'd2',
      }));
      await store.upsert(link({
        downstreamResponseId: 'd_sib',
        upstreamId: 'up_a',
        upstreamResponseId: 'u_sib',
        parentDownstreamResponseId: 'd1',
      }));
      await store.upsert(link({
        downstreamResponseId: 'd_other_up',
        upstreamId: 'up_b',
        upstreamResponseId: 'u_other_up',
        parentDownstreamResponseId: null,
      }));
      await store.upsert(link({
        apiKeyId: 'key_2',
        downstreamResponseId: 'd1',
        upstreamId: 'up_a',
        upstreamResponseId: 'u_key2',
        parentDownstreamResponseId: null,
      }));

      const deletedUpstreamIds = await store.deleteAncestors('key_1', 'd3');
      expect([...deletedUpstreamIds].toSorted()).toEqual(['u1', 'u2', 'u3']);

      expect(await store.lookup('key_1', 'd1', 0)).toBeNull();
      expect(await store.lookup('key_1', 'd2', 0)).toBeNull();
      expect(await store.lookup('key_1', 'd3', 0)).toBeNull();
      expect((await store.lookup('key_1', 'd_sib', 0))?.upstreamResponseId).toBe('u_sib');
      expect((await store.lookup('key_1', 'd_other_up', 0))?.upstreamResponseId).toBe('u_other_up');
      expect((await store.lookup('key_2', 'd1', 0))?.upstreamResponseId).toBe('u_key2');
    });

    test('deleteExpiredBatch, deleteExpiredBatchForKey, and findOldestExpiresAt drain expired and inactive-key links', async () => {
      const repo = await createRepo();
      await seedFixtures(repo);
      const store = repo.responsesUpstreamLinks;

      await store.upsert(link({ downstreamResponseId: 'e1', expiresAt: 1_000 }));
      await store.upsert(link({ downstreamResponseId: 'e2', expiresAt: 2_000 }));
      await store.upsert(link({ downstreamResponseId: 'live', expiresAt: 10_000 }));
      await store.upsert(link({ apiKeyId: 'key_2', downstreamResponseId: 'k2_live', expiresAt: 50_000 }));

      expect(await store.findOldestExpiresAt('key_1')).toBe(1_000);
      expect(await store.deleteExpiredBatch(2_000, 1)).toBe(1);
      expect(await store.lookup('key_1', 'e1', 0)).toBeNull();
      expect(await store.lookup('key_1', 'e2', 0)).not.toBeNull();

      expect(await store.deleteExpiredBatchForKey('key_1', 2_000, 10)).toBe(1);
      expect(await store.lookup('key_1', 'e2', 0)).toBeNull();
      expect(await store.findOldestExpiresAt('key_1')).toBe(10_000);

      // Disabling retention on key_2 makes all of key_2's links collectible by deleteExpiredBatchForKey.
      await repo.clientSettings.save('key', 'key_2', { openaiResponsesRetentionSeconds: 0 });
      expect(await store.deleteExpiredBatchForKey('key_2', 2_000, 10)).toBe(1);
      expect(await store.lookup('key_2', 'k2_live', 0)).toBeNull();
      expect(await store.findOldestExpiresAt('key_2')).toBeNull();

      // Soft-deleting key_1 makes its remaining live links collectible too.
      await repo.apiKeys.softDelete('key_1');
      expect(await store.deleteExpiredBatchForKey('key_1', 2_000, 10)).toBe(1);
      expect(await store.lookup('key_1', 'live', 0)).toBeNull();
    });

    test('cascades deletes when upstreams or api keys are removed and clears on deleteAll', async () => {
      const repo = await createRepo();
      await seedFixtures(repo);
      const store = repo.responsesUpstreamLinks;

      await store.upsert(link({ apiKeyId: 'key_1', downstreamResponseId: 'r_up_a', upstreamId: 'up_a' }));
      await store.upsert(link({ apiKeyId: 'key_1', downstreamResponseId: 'r_up_b', upstreamId: 'up_b' }));

      expect(await repo.upstreams.delete('up_a')).toBe(true);
      expect(await store.lookup('key_1', 'r_up_a', 0)).toBeNull();
      expect(await store.lookup('key_1', 'r_up_b', 0)).not.toBeNull();

      await repo.apiKeys.deleteAll();
      expect(await store.lookup('key_1', 'r_up_b', 0)).toBeNull();

      await seedFixtures(repo);
      await store.upsert(link({ apiKeyId: 'key_1', downstreamResponseId: 'r_clear', upstreamId: 'up_a' }));
      await store.deleteAll();
      expect(await store.lookup('key_1', 'r_clear', 0)).toBeNull();
    });
  });
};

runContractSuite('SQLite', async () => new SqlRepo(await createSqliteTestDb()));
runContractSuite('InMemory', async () => new InMemoryRepo());

test('SQLite foreign key cascade deletes responses_upstream_links when a single api_keys row is deleted', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  await seedFixtures(repo);

  await repo.responsesUpstreamLinks.upsert(link({ apiKeyId: 'key_1', downstreamResponseId: 'r1', upstreamId: 'up_a' }));
  await repo.responsesUpstreamLinks.upsert(link({ apiKeyId: 'key_2', downstreamResponseId: 'r2', upstreamId: 'up_a' }));

  await db.prepare('DELETE FROM api_keys WHERE id = ?').bind('key_1').run();

  expect(await repo.responsesUpstreamLinks.lookup('key_1', 'r1', 0)).toBeNull();
  expect(await repo.responsesUpstreamLinks.lookup('key_2', 'r2', 0)).not.toBeNull();
});

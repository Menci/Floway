import { describe, expect, test } from 'vitest';

import { OPENAI_RESPONSES_REFRESH_GRANULARITY_MS } from '../../src/openai-responses/retention.ts';
import { SqlRepo } from '../../src/sql.ts';
import type {
  ApiKey,
  Repo,
  StoredResponsesUpstreamLink,
} from '../../src/types.ts';
import { InMemoryRepo } from '../memory.ts';
import { createSqliteTestDb } from '../test-sqlite.ts';
import { saveUpstreamForTest } from '../upstreams.ts';
import type { UpstreamRecord } from '@floway-dev/upstream';

const DAY_MS = OPENAI_RESPONSES_REFRESH_GRANULARITY_MS;
const DAY_ZERO = Date.UTC(2026, 3, 1);
const atDay = (day: number): number => DAY_ZERO + day * DAY_MS;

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
  expiresAt: 20_000,
  createdAt: 1_000,
  ...overrides,
});

const seedSnapshot = async (
  repo: Repo,
  apiKeyId: string,
  id: string,
  refreshedAt = atDay(1),
): Promise<void> => {
  await repo.openaiResponsesSnapshots.insert({
    id,
    apiKeyId,
    itemIds: ['item_1'],
    refreshedAt,
  });
};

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
    test('upsert and lookup enforce API key scoping, strict expiry boundary, monotonic expiresAt, and snapshot FK', async () => {
      const repo = await createRepo();
      await seedFixtures(repo);
      const store = repo.responsesUpstreamLinks;

      // Upsert rejects when no matching downstream snapshot exists.
      await expect(store.upsert(link({ downstreamResponseId: 'resp_missing_snap' }))).rejects.toThrow();

      await seedSnapshot(repo, 'key_1', 'resp_1');
      await seedSnapshot(repo, 'key_2', 'resp_1');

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

    test('deleteExpiredBatch drains oldest expired links while keeping live links intact', async () => {
      const repo = await createRepo();
      await seedFixtures(repo);
      const store = repo.responsesUpstreamLinks;

      await seedSnapshot(repo, 'key_1', 'e1');
      await seedSnapshot(repo, 'key_1', 'e2');
      await seedSnapshot(repo, 'key_1', 'live');
      await store.upsert(link({ downstreamResponseId: 'e1', expiresAt: 1_000 }));
      await store.upsert(link({ downstreamResponseId: 'e2', expiresAt: 2_000 }));
      await store.upsert(link({ downstreamResponseId: 'live', expiresAt: 10_000 }));

      expect(await store.deleteExpiredBatch(2_000, 1)).toBe(1);
      expect(await store.lookup('key_1', 'e1', 0)).toBeNull();
      expect(await store.lookup('key_1', 'e2', 0)).not.toBeNull();
      expect(await store.deleteExpiredBatch(2_000, 10)).toBe(1);
      expect(await store.lookup('key_1', 'e2', 0)).toBeNull();
      expect(await store.lookup('key_1', 'live', 2_000)).not.toBeNull();
    });

    test('cascades deletes when snapshots expire or clear, while snapshot refresh preserves links', async () => {
      const repo = await createRepo();
      await seedFixtures(repo);
      const store = repo.responsesUpstreamLinks;

      await seedSnapshot(repo, 'key_1', 'snap_old', atDay(1));
      await seedSnapshot(repo, 'key_1', 'snap_fresh', atDay(4));
      await store.upsert(link({ downstreamResponseId: 'snap_old', upstreamResponseId: 'u_old', expiresAt: atDay(30) }));
      await store.upsert(link({ downstreamResponseId: 'snap_fresh', upstreamResponseId: 'u_fresh', expiresAt: atDay(30) }));

      // Refreshing snap_fresh via ON CONFLICT DO UPDATE must NOT trigger cascade deletion.
      await seedSnapshot(repo, 'key_1', 'snap_fresh', atDay(5));
      expect((await store.lookup('key_1', 'snap_fresh', atDay(5)))?.upstreamResponseId).toBe('u_fresh');

      // Expiring snap_old (Day 1 under 1-day retention at Day 5) cascades to delete its upstream link.
      expect(await repo.openaiResponsesSnapshots.deleteExpiredBatch('key_1', atDay(5), 10)).toBe(1);
      expect(await store.lookup('key_1', 'snap_old', 0)).toBeNull();
      expect((await store.lookup('key_1', 'snap_fresh', atDay(5)))?.upstreamResponseId).toBe('u_fresh');

      // Disabling retention and sweeping snapshots cascades to delete remaining links too.
      await repo.clientSettings.save('key', 'key_1', { openaiResponsesRetentionSeconds: 0 });
      expect(await repo.openaiResponsesSnapshots.deleteExpiredBatch('key_1', atDay(5), 10)).toBe(1);
      expect(await store.lookup('key_1', 'snap_fresh', 0)).toBeNull();

      // Snapshot deleteAll cascades to links.
      await seedSnapshot(repo, 'key_2', 'snap_k2', atDay(5));
      await store.upsert(link({ apiKeyId: 'key_2', downstreamResponseId: 'snap_k2', expiresAt: atDay(30) }));
      await repo.openaiResponsesSnapshots.deleteAll();
      expect(await store.lookup('key_2', 'snap_k2', 0)).toBeNull();
    });

    test('cascades deletes when upstreams or api keys are removed and clears on deleteAll', async () => {
      const repo = await createRepo();
      await seedFixtures(repo);
      const store = repo.responsesUpstreamLinks;

      await seedSnapshot(repo, 'key_1', 'r_up_a');
      await seedSnapshot(repo, 'key_1', 'r_up_b');
      await store.upsert(link({ apiKeyId: 'key_1', downstreamResponseId: 'r_up_a', upstreamId: 'up_a' }));
      await store.upsert(link({ apiKeyId: 'key_1', downstreamResponseId: 'r_up_b', upstreamId: 'up_b' }));

      expect(await repo.upstreams.delete('up_a')).toBe(true);
      expect(await store.lookup('key_1', 'r_up_a', 0)).toBeNull();
      expect(await store.lookup('key_1', 'r_up_b', 0)).not.toBeNull();

      await repo.apiKeys.deleteAll();
      expect(await store.lookup('key_1', 'r_up_b', 0)).toBeNull();

      await seedFixtures(repo);
      await seedSnapshot(repo, 'key_1', 'r_clear');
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

  await seedSnapshot(repo, 'key_1', 'r1');
  await seedSnapshot(repo, 'key_2', 'r2');
  await repo.responsesUpstreamLinks.upsert(link({ apiKeyId: 'key_1', downstreamResponseId: 'r1', upstreamId: 'up_a' }));
  await repo.responsesUpstreamLinks.upsert(link({ apiKeyId: 'key_2', downstreamResponseId: 'r2', upstreamId: 'up_a' }));

  await db.prepare('DELETE FROM api_keys WHERE id = ?').bind('key_1').run();

  expect(await repo.responsesUpstreamLinks.lookup('key_1', 'r1', 0)).toBeNull();
  expect(await repo.responsesUpstreamLinks.lookup('key_2', 'r2', 0)).not.toBeNull();
});

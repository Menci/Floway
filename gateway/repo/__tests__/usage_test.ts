import { expect, test } from 'vitest';

import { usageHourAt } from '../src/quota-usage.ts';
import { SqlRepo } from '../src/sql.ts';
import type { ApiKey, Repo, UsageOverviewQueryOptions } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { type CompletedStatement, recordCompletedStatements } from './recording-sql.ts';
import { assertD1CompoundSelectLimit, createSqliteTestDb } from './test-sqlite.ts';
import { tokenRatesFromUsage, tokenUsageMetrics } from './usage-metrics.ts';
import type { UsageRecord } from '@floway-dev/gateway-contracts';
import type { PriceVector } from '@floway-dev/pricing';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

// The usage repo threads the (service tier × input length) grid coordinate
// through persistence. These cases run against both backends — the SQL repo
// applies every migration (including canonical pricing selector storage) against a real sql.js database, and the in-memory repo mirrors the
// same bucket identity — so the two stay behaviorally identical.
const backends: { name: string; make: () => Promise<Repo> }[] = [
  { name: 'sql', make: async () => new SqlRepo(await createSqliteTestDb()) },
  { name: 'memory', make: () => Promise.resolve(new InMemoryRepo()) },
];

const longPricing: PriceVector = { input_tokens: '0.00001', input_cache_read_tokens: '0.000001', output_tokens: '0.000045' };

const record = (overrides: Partial<UsageRecord>): UsageRecord => ({
  keyId: 'key-1',
  model: 'gpt-5.6-sol',
  upstream: 'up_chatgpt',
  hour: '2026-07-12T00',
  pricingSelector: {},
  requests: 1,
  metrics: tokenUsageMetrics({ input: 300_000, input_cache_read: 20_000, output: 100_000 }, longPricing),
  ...overrides,
});

const apiKey = (id: string, userId: number): ApiKey => ({
  id,
  userId,
  name: id,
  key: `raw-${id}`,
  serverSecret: String(userId).padStart(2, '0').repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: null,
});

const query = (repo: Repo) => repo.usage.query({ keyIds: ['key-1'], start: '2026-07-12T00', end: '2026-07-12T01' });

for (const backend of backends) {
  test(`${backend.name} quota usage combines only the priced scope's precise boundary and complete hours`, async () => {
    const repo = await backend.make();
    await repo.apiKeys.save(apiKey('key-1', 1));
    await repo.apiKeys.save({ ...apiKey('old-key', 1), serverSecret: 'fe'.repeat(32), deletedAt: '2026-07-12T01:00:00Z' });
    await repo.users.save({ id: 2, username: 'second-user', email: null, isAdmin: false, passwordHash: null, createdAt: new Date(0).toISOString(), deletedAt: null });
    await repo.apiKeys.save(apiKey('other-key', 2));
    const start = Date.parse('2026-07-12T00:30:00Z');
    const through = Date.parse('2026-07-12T01:05:00Z');
    const accept = async (keyId: string, upstream: string, timestamp: number, spentUsd: string) => {
      await repo.usage.record(record({
        keyId, upstream, hour: usageHourAt(timestamp), metrics: [{ metric: 'input_tokens', quantity: spentUsd, unitPrice: '1' }],
      }), { id: crypto.randomUUID(), keyId, upstream, timestamp, spentUsd, unpriced: false });
    };
    await accept('key-1', 'up_chatgpt', start - 1, '4');
    await accept('old-key', 'up_chatgpt', start, '0.6');
    await accept('other-key', 'up_chatgpt', start, '8');
    await accept('key-1', 'up_ollama', start, '2');
    await accept('key-1', 'up_chatgpt', through, '0.9');
    await repo.usage.record(record({
      hour: '2026-07-12T01',
      metrics: [{ metric: 'output_tokens', quantity: '5', unitPrice: null }],
    }));
    const window = { userId: 1, upstreamId: 'up_chatgpt', start, through };
    assertEquals(await repo.usage.queryQuotaUsage(window), { spentUsd: '1.5', unpriced: true, partialHistory: false });
    assertEquals(await repo.usage.queryQuotaUsage({ ...window, upstreamId: null }), { spentUsd: '3.5', unpriced: true, partialHistory: false });
    await repo.usage.record(record({ metrics: [{ metric: 'input_tokens', quantity: '1', unitPrice: '1' }] }));
    assertEquals(await repo.usage.queryQuotaUsage(window), { spentUsd: '1.5', unpriced: true, partialHistory: true });
  });

  test(`${backend.name} usage repo scopes a time window to a set of keys`, async () => {
    const repo = await backend.make();
    await Promise.all([
      repo.usage.record(record({ keyId: 'key-1', requests: 1 })),
      repo.usage.record(record({ keyId: 'key-2', requests: 2 })),
      repo.usage.record(record({ keyId: 'key-3', requests: 3 })),
      repo.usage.record(record({ keyId: 'key-2', hour: '2026-07-12T01', requests: 4 })),
    ]);

    const scoped = await repo.usage.query({ keyIds: ['key-2', 'key-2', 'key-3'], start: '2026-07-12T00', end: '2026-07-12T01' });
    assertEquals(scoped.map(row => [row.keyId, row.requests]), [['key-2', 2], ['key-3', 3]]);
    assertEquals(await repo.usage.query({ keyIds: [], start: '2026-07-12T00', end: '2026-07-12T01' }), []);
    assertEquals((await repo.usage.query({ start: '2026-07-12T00', end: '2026-07-12T01' })).length, 3);
  });

  test(`${backend.name} usage repo folds the selected input-length pricing entry into per-metric unit prices at write time`, async () => {
    const repo = await backend.make();
    await repo.usage.record(record({ pricingSelector: { inputTokens: { operator: 'gt', value: 272000 } } }));
    const [row] = await query(repo);
    assertEquals(row.pricingSelector, { inputTokens: { operator: 'gt', value: 272000 } });
    // The whole bucket is priced at the long-band rates, not the base rates.
    // Only metrics that carry tokens get a unit-price snapshot.
    assertEquals(tokenRatesFromUsage(row), longPricing);
  });

  test(`${backend.name} usage repo retains the request when metric validation fails`, async () => {
    const repo = await backend.make();
    await assertRejects(() => repo.usage.record(record({
      metrics: [{ metric: 'input_tokens', quantity: '01.0', unitPrice: null }],
    })), TypeError);
    const [stored] = await query(repo);
    assertEquals(stored.requests, 1);
    assertEquals(stored.metrics, []);
  });
}

test('SQL usage hydration rejects vocabulary unknown to the current application', async () => {
  const db = await createSqliteTestDb();
  await db.prepare(`INSERT INTO usage (
    key_id, model, upstream, hour, pricing_selector,
    metric, quantity, unit_price
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    'key-1', 'model', null, '2026-07-12T00', '{}',
    'reasoning', '1', null,
  ).run();
  await assertRejects(() => new SqlRepo(db).usage.listAll(), TypeError);
});

test('SQL usage repo atomically rolls concurrent decimal writes into one metric row', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  await Promise.all(Array.from({ length: 50 }, () => repo.usage.record(record({
    metrics: [{ metric: 'input_tokens', quantity: '0.1', unitPrice: '0.000002' }],
  }))));

  const [stored] = await query(repo);
  assertEquals(stored.metrics, [{ metric: 'input_tokens', quantity: '5', unitPrice: '0.000002' }]);
  assertEquals(stored.requests, 50);
  assertEquals(await db.prepare('SELECT COUNT(*) AS count FROM usage').first(), { count: 1 });
});

test('SQL usage preserves a committed count when the batch response is lost', async () => {
  const db = await createSqliteTestDb();
  const failure = new Error('D1 response lost');
  const repo = new SqlRepo({
    prepare: sql => db.prepare(sql),
    exec: sql => db.exec(sql),
    async batch(statements) {
      await db.batch!(statements);
      throw failure;
    },
  });

  await expect(repo.usage.record(record({ metrics: [{ metric: 'input_tokens', quantity: '3', unitPrice: null }] }))).rejects.toBe(failure);
  const [stored] = await query(repo);
  assertEquals(stored.requests, 1);
  assertEquals(stored.metrics, [{ metric: 'input_tokens', quantity: '3', unitPrice: null }]);
});

test('SQL usage overview matches the in-memory oracle across filters, facets, axes, and exact decimals', async () => {
  const sql = new SqlRepo(await createSqliteTestDb());
  const memory = new InMemoryRepo();
  const repos = [sql, memory];
  for (const repo of repos) {
    await repo.apiKeys.save(apiKey('key-1', 1));
    await repo.apiKeys.save(apiKey('key-2', 2));
    await Promise.all([
      repo.usage.set(record({
        keyId: 'key-1', model: 'model-a', upstream: null,
        hour: '2026-11-01T05', requests: 1,
        metrics: [{ metric: 'input_tokens', quantity: '9007199254740992', unitPrice: '0.0000001' }],
      })),
      repo.usage.set(record({
        keyId: 'key-1', model: 'model-a', upstream: null,
        hour: '2026-11-01T06', requests: 2,
        pricingSelector: { serviceTier: 'priority' },
        metrics: [{ metric: 'input_tokens', quantity: '0.1', unitPrice: '0.2' }],
      })),
      repo.usage.set(record({
        keyId: 'key-2', model: 'model-b', upstream: 'none',
        hour: '2026-11-01T06', requests: 4,
        metrics: [{ metric: 'output_tokens', quantity: '3', unitPrice: null }],
      })),
      repo.usage.set(record({
        keyId: 'ghost', model: 'model-b', upstream: null,
        hour: '2026-11-01T07', requests: 8,
        metrics: [{ metric: 'input_tokens', quantity: '0', unitPrice: '0.3' }],
      })),
    ]);
  }
  const options: UsageOverviewQueryOptions = {
    actorUserId: 1,
    isAdmin: true,
    visibleUserIds: [],
    visibleUpstreams: [],
    start: '2026-11-01T05',
    end: '2026-11-01T08',
    ownedKeysOnly: false,
    filters: { keyIds: [], userIds: [], models: ['model-a', 'model-b'], upstreams: ['none'] },
    bucket: { origin: '2026-11-01T05', hours: 2 },
    hourlyBuckets: [],
  };

  for (const bucket of [options.bucket, { origin: options.start, hours: 1 }, 'all'] as const) {
    for (const actor of [
      { actorUserId: 1, isAdmin: true, visibleUserIds: [], visibleUpstreams: [] },
      { actorUserId: 2, isAdmin: false, visibleUserIds: [2], visibleUpstreams: [] },
      { actorUserId: 2, isAdmin: false, visibleUserIds: [1, 2], visibleUpstreams: [] },
      { actorUserId: 2, isAdmin: false, visibleUserIds: [], visibleUpstreams: ['none'] },
    ]) {
      for (const ownedKeysOnly of [false, true]) {
        for (const filters of [
          { keyIds: [], userIds: [], models: [], upstreams: [] },
          { keyIds: [], userIds: [0], models: [], upstreams: [] },
          { keyIds: ['key-1'], userIds: [1], models: ['model-a'], upstreams: ['none'] },
          { keyIds: [], userIds: [], models: ['missing'], upstreams: [] },
        ]) {
          const queryOptions = { ...options, ...actor, ownedKeysOnly, bucket, filters };
          assertEquals(
            await sql.usage.queryOverview(queryOptions),
            await memory.usage.queryOverview(queryOptions),
          );
        }
      }
    }
  }

  const allHours = { ...options, bucket: 'all' } as const;
  const [expected] = await memory.usage.queryOverview(allHours);
  const [actual] = await sql.usage.queryOverview(allHours);

  assertEquals(actual, expected);
  assertEquals(actual!.dimensionValues, {
    keyIds: ['key-1'],
    userIds: [0, 1, 2],
    models: ['model-a', 'model-b'],
    upstreams: ['none', 'upstream:none'],
  });
  assertEquals(actual!.axes.none[0], {
    group: 'all',
    requests: 11,
    metrics: [{ metric: 'input_tokens', quantity: '9007199254740992.1' }],
    cost: '900719925.4940992',
  });
  const [limited] = await sql.usage.queryOverview({ ...allHours, actorUserId: 2, isAdmin: false, visibleUserIds: [2] });
  assertEquals([limited!.firstHour, limited!.lastHour], ['2026-11-01T06', '2026-11-01T06']);
});

test('SQL usage overview stays within the D1 compound-select limit and returns grouped term cardinality', async () => {
  const db = await createSqliteTestDb();
  const seedRepo = new SqlRepo(db);
  await seedRepo.apiKeys.save(apiKey('key-1', 1));
  await Promise.all(Array.from({ length: 80 }, (_, index) => seedRepo.usage.set(record({
    model: 'shared-model',
    pricingSelector: { serviceTier: `tier-${index}` },
    metrics: [{ metric: 'input_tokens', quantity: String(index + 1) as `${number}`, unitPrice: '0.5' }],
  }))));
  const completed: CompletedStatement[] = [];
  const repo = new SqlRepo(recordCompletedStatements(db, completed));

  const [overview] = await repo.usage.queryOverview({
    actorUserId: 1,
    isAdmin: true,
    visibleUserIds: [],
    visibleUpstreams: [],
    start: '2026-07-12T00',
    end: '2026-07-12T01',
    ownedKeysOnly: false,
    filters: { keyIds: [], userIds: [], models: [], upstreams: [] },
    bucket: { origin: '2026-07-12T00', hours: 1 },
    hourlyBuckets: [],
  });

  const rawRows = await db.prepare('SELECT (SELECT COUNT(*) FROM usage) + (SELECT COUNT(*) FROM usage_requests) AS count')
    .first<{ count: number }>();
  const aggregate = completed.find(statement => statement.query.startsWith('/* usage-overview */'));
  if (!aggregate || !rawRows) throw new Error('Usage overview SQL evidence was not captured');
  assertD1CompoundSelectLimit(aggregate.query);
  assertEquals(rawRows.count, 160);
  assertEquals(aggregate.resultCount < rawRows.count, true);
  assertEquals(overview!.axes.none[0], {
    group: 'all', requests: 80,
    metrics: [{ metric: 'input_tokens', quantity: '3240' }], cost: '1620',
  });
});

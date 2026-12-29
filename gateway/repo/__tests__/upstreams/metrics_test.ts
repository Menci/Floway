import { describe, expect, it } from 'vitest';

import { SqlRepo } from '../../src/sql.ts';
import { InMemoryRepo } from '../memory.ts';
import { createSqliteTestDb } from '../test-sqlite.ts';
import type { UpstreamMetricRecord } from '@floway-dev/gateway-contracts';
import type { UpstreamMetricIdentity } from '@floway-dev/upstream-shared';

const point = (timestamp: number, value: number, identity: UpstreamMetricIdentity = { name: 'quota.remaining', labels: { quota: 'premium_interactions' } }): UpstreamMetricRecord => ({ upstreamId: 'up-1', ...identity, timestamp, value });

for (const [name, create] of [
  ['SQL', async () => new SqlRepo(await createSqliteTestDb())],
  ['memory', async () => new InMemoryRepo()],
] as const) {
  describe(`${name} upstream metrics gauges`, () => {
    it('restores complete gauge snapshots and clears them for replacement imports', async () => {
      const repo = (await create()).upstreamMetrics;
      await repo.set(point(70_000, 20));
      await repo.set(point(1_000, 20));
      await repo.set(point(70_000, 30));
      await repo.record(point(20_000, 25));
      expect(await repo.listAll()).toEqual([point(20_000, 25), point(70_000, 30)]);
      await repo.deleteAll();
      expect(await repo.query('up-1', 0, 90_000, 60_000)).toEqual([]);
    });

    it('records unchanged values and keeps the latest observation in each minute across delayed arrivals', async () => {
      const repo = (await create()).upstreamMetrics;
      await repo.record(point(1_000, 20));
      await repo.record(point(61_000, 20));
      await repo.record(point(121_000, 30));
      await repo.record(point(80_000, 25));
      await repo.record(point(70_000, 24));
      await repo.record(point(121_000, 40, { name: 'quota.remaining', labels: { quota: 'future_metric' } }));
      await repo.record({ ...point(121_000, 90), upstreamId: 'up-2' });
      const records = await repo.listAll();
      expect(await repo.query('up-1', 0, 180_000, 60_000)).toHaveLength(4);
      expect(records).toHaveLength(5);
      expect(records.filter(record => record.upstreamId === 'up-1' && record.name === 'quota.remaining' && record.labels.quota === 'premium_interactions')).toEqual([point(1_000, 20), point(80_000, 25), point(121_000, 30)]);
    });

    it('downsamples each series to its latest sample per step counted from the interval start', async () => {
      const repo = (await create()).upstreamMetrics;
      const other = { name: 'quota.remaining', labels: { quota: 'chat' } };
      for (const [timestamp, value] of [[10_000, 1], [70_000, 2], [130_000, 3], [190_000, 4], [250_000, 5], [310_000, 6]] as const) {
        await repo.record(point(timestamp, value));
      }
      await repo.record(point(100_000, 7, other));
      await repo.record(point(200_000, 8, other));
      expect(await repo.query('up-1', 10_000, 320_000, 120_000)).toEqual([
        point(70_000, 2), point(100_000, 7, other), point(190_000, 4), point(200_000, 8, other), point(310_000, 6),
      ]);
      await repo.record({ ...point(220_000, 90, other), upstreamId: 'up-2' });
      expect(await repo.latestPerSeries('up-1', 250_000)).toEqual([point(200_000, 8, other), point(190_000, 4)]);
    });

    it('ignores initial and repeated full readings and checks the previous sample across a cursor', async () => {
      const repo = (await create()).upstreamMetrics;
      const percent = { name: 'percent', labels: {} };
      const values = [0, 20, 0, 0, 100, 100, 0, 100, 0, 100];
      for (const [i, value] of values.entries()) await repo.record(point(i * 60_000, value, percent));
      expect(await repo.resetStarts('up-1', percent, 0, 480_000, undefined, 4)).toEqual([360_000, 120_000]);
      expect(await repo.resetStarts('up-1', percent, 100, 600_000, 240_000, 2)).toEqual([240_000, 420_000]);
      expect(await repo.resetStarts('up-1', percent, 0, 480_001, 120_001, 1, 'desc')).toEqual([480_000]);
      expect(await repo.resetStarts('up-1', percent, 0, 540_001, 480_001, 1, 'desc')).toEqual([]);
    });

    it('requires a rising balance and simultaneous allowance samples for an absolute refill', async () => {
      const repo = (await create()).upstreamMetrics;
      const balance = { name: 'balance', labels: {} };
      const cap = { name: 'cap', labels: {} };
      for (const [i, [amount, limit]] of [[40, 100], [40, 40], [20, 100], [100, 100], [50, 100], [100, 100], [10, 20], [30, 30], [30, 30]].entries()) {
        await repo.record(point(i * 60_000, amount, balance));
        await repo.record(point(i * 60_000 + (i === 2 ? 1 : 0), limit, cap));
      }
      expect(await repo.resetStarts('up-1', balance, cap, 600_000, undefined, 4)).toEqual([420_000, 300_000]);
      expect(await repo.resetStarts('up-1', balance, cap, 420_001, 360_001, 1, 'desc')).toEqual([420_000]);
    });
  });
}

it('shares per-minute coalescing and ordering across independent SQL repository instances', async () => {
  const db = await createSqliteTestDb();
  const first = new SqlRepo(db).upstreamMetrics;
  const second = new SqlRepo(db).upstreamMetrics;
  await Promise.all([first.record(point(1_000, 20)), second.record(point(20_000, 30))]);
  await first.record(point(10_000, 25));
  expect(await second.query('up-1', 0, 60_000, 60_000)).toEqual([point(20_000, 30)]);
});

it('stores canonical flat metric label objects in SQLite', async () => {
  const repo = new SqlRepo(await createSqliteTestDb()).upstreamMetrics;
  await repo.set(point(1_000, 20, { name: 'quota.remaining', labels: { z: 'last', a: 'first' } }));
  expect(await repo.listAll()).toEqual([point(1_000, 20, { name: 'quota.remaining', labels: { a: 'first', z: 'last' } })]);
  for (const labels of [[], { nested: {} }, { missing: undefined }, { infinite: Infinity }]) {
    await expect(repo.set(point(61_000, 20, { name: 'invalid', labels } as never))).rejects.toThrow();
  }
});

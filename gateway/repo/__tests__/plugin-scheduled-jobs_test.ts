import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Repo } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

const runSharedContract = (label: string, createRepo: () => Promise<Repo>) => {
  describe(`PluginScheduledJobsRepo (${label})`, () => {
    test('tryClaim handles initial claim, lock protection, expired lock recovery, interval gating, and markFinished', async () => {
      const repo = await createRepo();

      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toBeNull();

      // Initial claim creates row with locked_until set and last_run_at null.
      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 10_000, 20_000, 60_000)).toBe(true);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: null,
        lockedUntil: 20_000,
        lastError: null,
      });

      // Active lock blocks concurrent claims before lock expiry.
      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 19_999, 29_999, 60_000)).toBe(false);

      // Expired lock recovers cleanly at locked_until === nowMs.
      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 20_000, 30_000, 60_000)).toBe(true);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: null,
        lockedUntil: 30_000,
        lastError: null,
      });

      // markFinished records error, advances lastRunAt, and releases lock.
      await repo.pluginScheduledJobs.markFinished('plugin.a', 'plugin.a:sync', 20_500, 'upstream 503');
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: 20_500,
        lockedUntil: null,
        lastError: 'upstream 503',
      });

      // Not due until intervalMs has elapsed since lastRunAt.
      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 80_499, 90_499, 60_000)).toBe(false);

      // Due at exact boundary (lastRunAt <= nowMs - intervalMs); previous lastError stays visible until markFinished.
      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 80_500, 90_500, 60_000)).toBe(true);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: 20_500,
        lockedUntil: 90_500,
        lastError: 'upstream 503',
      });

      // Subsequent success clears lastError.
      await repo.pluginScheduledJobs.markFinished('plugin.a', 'plugin.a:sync', 80_750, null);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: 80_750,
        lockedUntil: null,
        lastError: null,
      });

      // markFinished does not resurrect deleted or non-existent rows.
      await repo.pluginScheduledJobs.markFinished('plugin.a', 'plugin.a:missing', 90_000, null);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:missing')).toBeNull();
    });

    test('listByPlugin orders deterministically and deleteStaleJobs / deleteAllForPlugin isolate plugins', async () => {
      const repo = await createRepo();

      await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:z-job', 1_000, 2_000, 10_000);
      await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:a-job', 1_000, 2_000, 10_000);
      await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:m-job', 1_000, 2_000, 10_000);
      await repo.pluginScheduledJobs.tryClaim('plugin.b', 'plugin.b:keep', 1_000, 2_000, 10_000);

      expect((await repo.pluginScheduledJobs.listByPlugin('plugin.a')).map(row => row.jobId)).toEqual([
        'plugin.a:a-job',
        'plugin.a:m-job',
        'plugin.a:z-job',
      ]);

      await repo.pluginScheduledJobs.deleteStaleJobs('plugin.a', ['plugin.a:m-job']);
      expect((await repo.pluginScheduledJobs.listByPlugin('plugin.a')).map(row => row.jobId)).toEqual([
        'plugin.a:m-job',
      ]);
      expect((await repo.pluginScheduledJobs.listByPlugin('plugin.b')).map(row => row.jobId)).toEqual([
        'plugin.b:keep',
      ]);

      await repo.pluginScheduledJobs.deleteStaleJobs('plugin.a', []);
      expect(await repo.pluginScheduledJobs.listByPlugin('plugin.a')).toEqual([]);
      expect((await repo.pluginScheduledJobs.listByPlugin('plugin.b')).map(row => row.jobId)).toEqual([
        'plugin.b:keep',
      ]);

      await repo.pluginScheduledJobs.deleteAllForPlugin('plugin.b');
      expect(await repo.pluginScheduledJobs.listByPlugin('plugin.b')).toEqual([]);
    });
  });
};

runSharedContract('sql', async () => new SqlRepo(await createSqliteTestDb()));
runSharedContract('memory', () => Promise.resolve(new InMemoryRepo()));

test('migration 0130 enforces CHECK constraints on plugin_scheduled_jobs', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);

  await expect(repo.pluginScheduledJobs.tryClaim('', 'p:job', 1000, 2000, 1000)).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.pluginScheduledJobs.tryClaim('p', '', 1000, 2000, 1000)).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.pluginScheduledJobs.tryClaim('p', 'p:job', 1000, -1, 1000)).rejects.toThrow(/CHECK constraint failed/i);

  expect(await repo.pluginScheduledJobs.tryClaim('p', 'p:job', 1000, 2000, 1000)).toBe(true);
  await expect(repo.pluginScheduledJobs.markFinished('p', 'p:job', -1, null)).rejects.toThrow(/CHECK constraint failed/i);
});

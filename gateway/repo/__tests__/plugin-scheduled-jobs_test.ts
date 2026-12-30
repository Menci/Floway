import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Repo } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

const runSharedContract = (label: string, createRepo: () => Promise<Repo>) => {
  describe(`PluginScheduledJobsRepo (${label})`, () => {
    test('tryClaim handles initial claim, lock protection, expired lock recovery, lock_token fencing, interval gating, and markFinished', async () => {
      const repo = await createRepo();

      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toBeNull();

      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 'tok-a1', 10_000, 20_000, 60_000)).toBe(true);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: null,
        lockedUntil: 20_000,
        lastError: null,
      });

      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 'tok-b1', 19_999, 29_999, 60_000)).toBe(false);

      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 'tok-b2', 20_000, 30_000, 60_000)).toBe(true);
      expect(await repo.pluginScheduledJobs.markFinished('plugin.a', 'plugin.a:sync', 'tok-a1', 20_100, 'stale worker A')).toBe(false);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: null,
        lockedUntil: 30_000,
        lastError: null,
      });

      expect(await repo.pluginScheduledJobs.markFinished('plugin.a', 'plugin.a:sync', 'tok-b2', 20_500, 'upstream 503')).toBe(true);
      expect(await repo.pluginScheduledJobs.markFinished('plugin.a', 'plugin.a:sync', 'tok-b2', 20_600, null)).toBe(false);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: 20_500,
        lockedUntil: null,
        lastError: 'upstream 503',
      });

      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 'tok-c1', 80_499, 90_499, 60_000)).toBe(false);

      expect(await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:sync', 'tok-c2', 80_500, 90_500, 60_000)).toBe(true);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: 20_500,
        lockedUntil: 90_500,
        lastError: 'upstream 503',
      });

      expect(await repo.pluginScheduledJobs.markFinished('plugin.a', 'plugin.a:sync', 'tok-c2', 80_750, null)).toBe(true);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:sync')).toEqual({
        pluginId: 'plugin.a',
        jobId: 'plugin.a:sync',
        lastRunAt: 80_750,
        lockedUntil: null,
        lastError: null,
      });

      expect(await repo.pluginScheduledJobs.markFinished('plugin.a', 'plugin.a:missing', 'tok-missing', 90_000, null)).toBe(false);
      expect(await repo.pluginScheduledJobs.get('plugin.a', 'plugin.a:missing')).toBeNull();
    });

    test('listAll and listByPlugin order deterministically and deleteStaleJobs / deleteAllForPlugin isolate plugins', async () => {
      const repo = await createRepo();

      await repo.pluginScheduledJobs.tryClaim('plugin.b', 'plugin.b:keep', 'tok-1', 1_000, 2_000, 10_000);
      await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:z-job', 'tok-2', 1_000, 2_000, 10_000);
      await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:a-job', 'tok-3', 1_000, 2_000, 10_000);
      await repo.pluginScheduledJobs.tryClaim('plugin.a', 'plugin.a:m-job', 'tok-4', 1_000, 2_000, 10_000);

      expect((await repo.pluginScheduledJobs.listAll()).map(row => `${row.pluginId}/${row.jobId}`)).toEqual([
        'plugin.a/plugin.a:a-job',
        'plugin.a/plugin.a:m-job',
        'plugin.a/plugin.a:z-job',
        'plugin.b/plugin.b:keep',
      ]);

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
      expect(await repo.pluginScheduledJobs.listAll()).toEqual([]);
    });
  });
};

runSharedContract('sql', async () => new SqlRepo(await createSqliteTestDb()));
runSharedContract('memory', () => Promise.resolve(new InMemoryRepo()));

test('migration 0130 enforces CHECK constraints on plugin_scheduled_jobs', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);

  await expect(repo.pluginScheduledJobs.tryClaim('', 'p:job', 'tok', 1000, 2000, 1000)).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.pluginScheduledJobs.tryClaim('p', '', 'tok', 1000, 2000, 1000)).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.pluginScheduledJobs.tryClaim('p', 'p:job', '', 1000, 2000, 1000)).rejects.toThrow(/CHECK constraint failed/i);
  await expect(repo.pluginScheduledJobs.tryClaim('p', 'p:job', 'tok', 1000, -1, 1000)).rejects.toThrow(/CHECK constraint failed/i);

  expect(await repo.pluginScheduledJobs.tryClaim('p', 'p:job', 'tok', 1000, 2000, 1000)).toBe(true);
  await expect(repo.pluginScheduledJobs.markFinished('p', 'p:job', 'tok', -1, null)).rejects.toThrow(/CHECK constraint failed/i);

  await expect(async () => {
    await db.prepare('INSERT INTO plugin_scheduled_jobs (plugin_id, job_id, locked_until, lock_token) VALUES (?, ?, ?, ?)')
      .bind('p', 'p:orphan-lock', 2000, null)
      .run();
  }).rejects.toThrow(/CHECK constraint failed/i);
  await expect(async () => {
    await db.prepare('INSERT INTO plugin_scheduled_jobs (plugin_id, job_id, locked_until, lock_token) VALUES (?, ?, ?, ?)')
      .bind('p', 'p:orphan-token', null, 'tok')
      .run();
  }).rejects.toThrow(/CHECK constraint failed/i);
});

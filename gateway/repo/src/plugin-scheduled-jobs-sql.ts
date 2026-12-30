import type {
  PluginScheduledJobsRepo,
  StoredPluginScheduledJob,
} from './types.ts';
import type { SqlDatabase } from '@floway-dev/platform';

interface PluginScheduledJobRow {
  plugin_id: string;
  job_id: string;
  last_run_at: number | null;
  locked_until: number | null;
  last_error: string | null;
}

const JOB_COLUMNS = 'plugin_id, job_id, last_run_at, locked_until, last_error';

const toStoredJob = (row: PluginScheduledJobRow): StoredPluginScheduledJob => ({
  pluginId: row.plugin_id,
  jobId: row.job_id,
  lastRunAt: row.last_run_at,
  lockedUntil: row.locked_until,
  lastError: row.last_error,
});

export class SqlPluginScheduledJobsRepo implements PluginScheduledJobsRepo {
  constructor(private readonly db: SqlDatabase) {}

  async tryClaim(
    pluginId: string,
    jobId: string,
    lockToken: string,
    nowMs: number,
    lockUntilMs: number,
    intervalMs: number,
  ): Promise<boolean> {
    const dueBeforeMs = nowMs - intervalMs;
    const row = await this.db
      .prepare(
        `INSERT INTO plugin_scheduled_jobs (plugin_id, job_id, last_run_at, locked_until, lock_token, last_error)
         VALUES (?, ?, NULL, ?, ?, NULL)
         ON CONFLICT (plugin_id, job_id) DO UPDATE SET
           locked_until = excluded.locked_until,
           lock_token = excluded.lock_token
         WHERE (plugin_scheduled_jobs.last_run_at IS NULL OR plugin_scheduled_jobs.last_run_at <= ?)
           AND (plugin_scheduled_jobs.locked_until IS NULL OR plugin_scheduled_jobs.locked_until <= ?)
         RETURNING job_id`,
      )
      .bind(pluginId, jobId, lockUntilMs, lockToken, dueBeforeMs, nowMs)
      .first<{ job_id: string }>();
    return row !== null;
  }

  async markFinished(
    pluginId: string,
    jobId: string,
    lockToken: string,
    finishedAtMs: number,
    lastError: string | null,
  ): Promise<boolean> {
    const row = await this.db
      .prepare(
        `UPDATE plugin_scheduled_jobs
         SET last_run_at = ?,
             locked_until = NULL,
             lock_token = NULL,
             last_error = ?
         WHERE plugin_id = ? AND job_id = ? AND lock_token = ?
         RETURNING job_id`,
      )
      .bind(finishedAtMs, lastError, pluginId, jobId, lockToken)
      .first<{ job_id: string }>();
    return row !== null;
  }

  async get(pluginId: string, jobId: string): Promise<StoredPluginScheduledJob | null> {
    const row = await this.db
      .prepare(
        `SELECT ${JOB_COLUMNS}
         FROM plugin_scheduled_jobs
         WHERE plugin_id = ? AND job_id = ?`,
      )
      .bind(pluginId, jobId)
      .first<PluginScheduledJobRow>();
    return row ? toStoredJob(row) : null;
  }

  async listAll(): Promise<StoredPluginScheduledJob[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${JOB_COLUMNS}
         FROM plugin_scheduled_jobs
         ORDER BY plugin_id ASC, job_id ASC`,
      )
      .all<PluginScheduledJobRow>();
    return results.map(toStoredJob);
  }

  async listByPlugin(pluginId: string): Promise<StoredPluginScheduledJob[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${JOB_COLUMNS}
         FROM plugin_scheduled_jobs
         WHERE plugin_id = ?
         ORDER BY job_id ASC`,
      )
      .bind(pluginId)
      .all<PluginScheduledJobRow>();
    return results.map(toStoredJob);
  }

  async deleteStaleJobs(pluginId: string, activeJobIds: readonly string[]): Promise<void> {
    await this.db
      .prepare(
        `DELETE FROM plugin_scheduled_jobs
         WHERE plugin_id = ?
           AND job_id NOT IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      )
      .bind(pluginId, JSON.stringify(activeJobIds))
      .run();
  }

  async deleteAllForPlugin(pluginId: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM plugin_scheduled_jobs WHERE plugin_id = ?')
      .bind(pluginId)
      .run();
  }
}

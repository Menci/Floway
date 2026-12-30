import {
  parseStoredManifest,
  type PluginScheduledJobExecutor,
} from '@floway-dev/gateway-plugins';
import { getRepo } from '@floway-dev/gateway-repo';

export const PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS = 5 * 60 * 1000;

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
  if (typeof timer !== 'object' || timer === null || !('unref' in timer)) return;
  const unref = timer.unref;
  if (typeof unref === 'function') unref.call(timer);
};

const formatJobError = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }
  return String(error);
};

export const runPluginScheduledJobs = async (
  runtimeLocation: string | null,
  executeJob: PluginScheduledJobExecutor,
): Promise<void> => {
  const repo = getRepo();
  const plugins = await repo.plugins.list();

  for (const record of plugins) {
    if (!record.enabled || record.archiveIncompatible) continue;
    const { manifest } = parseStoredManifest(record.manifestJson);
    const jobs = manifest?.contributions.scheduledJobs;
    if (jobs === undefined) continue;

    for (const job of jobs) {
      const claimNowMs = Date.now();
      const lockUntilMs = claimNowMs + PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS;
      const claimed = await repo.pluginScheduledJobs.tryClaim(
        record.id,
        job.id,
        claimNowMs,
        lockUntilMs,
        job.intervalMs,
      );
      if (!claimed) continue;

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(
          new Error(
            `Plugin scheduled job "${job.id}" exceeded lock duration (${PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS}ms)`,
          ),
        );
      }, PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS);
      unrefTimer(timer);

      let jobError: string | null = null;
      try {
        await executeJob(record.id, job.id, {
          signal: controller.signal,
          runtimeLocation,
        });
      } catch (err) {
        jobError = formatJobError(err);
        console.error(`[scheduled] plugin job "${job.id}" (${record.id}) failed`, err);
      } finally {
        clearTimeout(timer);
      }

      await repo.pluginScheduledJobs.markFinished(record.id, job.id, Date.now(), jobError);
    }
  }
};

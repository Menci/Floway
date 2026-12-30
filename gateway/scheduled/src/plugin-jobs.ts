import {
  parseStoredManifest,
  type PluginScheduledJobExecutor,
} from '@floway-dev/gateway-plugins';
import {
  getRepo,
  type StoredPluginRecord,
  type StoredPluginScheduledJob,
} from '@floway-dev/gateway-repo';

export const PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS = 5 * 60 * 1000;

const SCHEDULED_JOBS_MANIFEST_KEY = '"scheduledJobs"';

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

const jobStateKey = (pluginId: string, jobId: string): string => `${pluginId}\0${jobId}`;

const isJobClaimable = (
  existing: StoredPluginScheduledJob | undefined,
  nowMs: number,
  intervalMs: number,
): boolean => {
  if (existing === undefined) return true;
  const isDue = existing.lastRunAt === null || existing.lastRunAt <= nowMs - intervalMs;
  const isUnlocked = existing.lockedUntil === null || existing.lockedUntil <= nowMs;
  return isDue && isUnlocked;
};

const runClaimedJobWithTimeout = async (
  pluginId: string,
  jobId: string,
  runtimeLocation: string | null,
  executeJob: PluginScheduledJobExecutor,
): Promise<string | null> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeoutError: Error | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timeoutError = new Error(
        `Scheduled job "${jobId}" exceeded lock timeout of ${PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS}ms`,
      );
      reject(timeoutError);
      controller.abort(timeoutError);
    }, PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS);
    unrefTimer(timer);
  });

  let jobError: string | null = null;
  try {
    const executionPromise = executeJob(pluginId, jobId, {
      signal: controller.signal,
      runtimeLocation,
    });
    // Log distinct late rejections from an abandoned handler after lock timeout,
    // which Promise.race would otherwise silently discard.
    executionPromise.catch(lateErr => {
      if (timeoutError !== undefined && lateErr !== timeoutError) {
        console.error(
          `[scheduled] plugin job "${jobId}" (${pluginId}) rejected after lock timeout`,
          lateErr,
        );
      }
    });
    await Promise.race([executionPromise, timeoutPromise]);
  } catch (err) {
    jobError = formatJobError(err);
    console.error(`[scheduled] plugin job "${jobId}" (${pluginId}) failed`, err);
  } finally {
    clearTimeout(timer);
  }

  return jobError;
};

export const runPluginScheduledJobs = async (
  runtimeLocation: string | null,
  executeJob: PluginScheduledJobExecutor,
): Promise<void> => {
  const repo = getRepo();
  const plugins = await repo.plugins.list();

  const candidates: Array<{
    readonly record: StoredPluginRecord;
    readonly jobs: ReadonlyArray<{ readonly id: string; readonly intervalMs: number }>;
  }> = [];
  for (const record of plugins) {
    if (!record.enabled || record.archiveIncompatible) continue;
    if (!record.manifestJson.includes(SCHEDULED_JOBS_MANIFEST_KEY)) continue;
    const { manifest } = parseStoredManifest(record.manifestJson);
    const jobs = manifest?.contributions.scheduledJobs;
    if (jobs === undefined || jobs.length === 0) continue;
    candidates.push({ record, jobs });
  }

  if (candidates.length === 0) return;

  const existingRows = new Map<string, StoredPluginScheduledJob>(
    (await repo.pluginScheduledJobs.listAll()).map(row => [jobStateKey(row.pluginId, row.jobId), row]),
  );

  let executedAnyJob = false;

  for (const { record, jobs } of candidates) {
    let validatedCurrentPlugin = false;

    for (const job of jobs) {
      if (!isJobClaimable(existingRows.get(jobStateKey(record.id, job.id)), Date.now(), job.intervalMs)) {
        continue;
      }

      if (executedAnyJob && !validatedCurrentPlugin) {
        const fresh = await repo.plugins.getById(record.id);
        if (
          fresh === null
          || !fresh.enabled
          || fresh.archiveIncompatible
          || fresh.sha256 !== record.sha256
        ) {
          break;
        }
        validatedCurrentPlugin = true;
      }

      const claimNowMs = Date.now();
      const lockToken = crypto.randomUUID();
      const lockUntilMs = claimNowMs + PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS;
      const claimed = await repo.pluginScheduledJobs.tryClaim(
        record.id,
        job.id,
        lockToken,
        claimNowMs,
        lockUntilMs,
        job.intervalMs,
      );
      if (!claimed) continue;

      executedAnyJob = true;
      validatedCurrentPlugin = false;

      const jobError = await runClaimedJobWithTimeout(
        record.id,
        job.id,
        runtimeLocation,
        executeJob,
      );

      await repo.pluginScheduledJobs.markFinished(
        record.id,
        job.id,
        lockToken,
        Date.now(),
        jobError,
      );
    }
  }
};

import { sweepExpirations } from './expiration-sweeps.ts';
import { scheduleModelsCacheRefreshes } from './models-refresh.ts';
import {
  PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS,
  runPluginScheduledJobs,
} from './plugin-jobs.ts';
import { sweepExpiredPluginStorage } from './plugin-storage.ts';
import { collectSpilledFiles } from './spilled-files.ts';
import { sweepUpstreamResponsesState } from './upstream-responses-state.ts';
import { runUpstreamScheduledTasks } from './upstreams.ts';
import type { WithUpstreamKind } from '@floway-dev/gateway-catalog';
import type { PluginScheduledJobExecutor } from '@floway-dev/gateway-plugins';
import type { ScheduledMaintenanceRepo } from '@floway-dev/gateway-repo';
import { getRepo } from '@floway-dev/gateway-repo';
import { getImageCacheStore, type BackgroundScheduler } from '@floway-dev/platform';

export { PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS, runPluginScheduledJobs };

export interface ScheduledMaintenanceOptions {
  readonly withUpstreamKind?: WithUpstreamKind;
  readonly runPluginScheduledJob?: PluginScheduledJobExecutor;
}

const MAINTENANCE_CLAIM_TIMEOUT_MS = 5 * 60 * 1000;
const MAINTENANCE_HEARTBEAT_INTERVAL_MS = 60 * 1000;

const unrefTimer = (timer: ReturnType<typeof setInterval>): void => {
  if (typeof timer !== 'object' || timer === null || !('unref' in timer)) return;
  const unref = timer.unref;
  if (typeof unref === 'function') unref.call(timer);
};

const startMaintenanceHeartbeat = (maintenance: ScheduledMaintenanceRepo, token: string): {
  assertOwned(): Promise<void>;
  stop(): Promise<void>;
} => {
  let renewal = Promise.resolve();
  let failure: { error: unknown } | null = null;
  const renew = (): void => {
    renewal = renewal.then(async () => {
      if (failure !== null) return;
      try {
        await maintenance.renew(token, Date.now());
      } catch (error) {
        failure = { error };
      }
    });
  };
  const timer = setInterval(renew, MAINTENANCE_HEARTBEAT_INTERVAL_MS);
  unrefTimer(timer);
  return {
    async assertOwned() {
      renew();
      await renewal;
      if (failure !== null) throw failure.error;
    },
    async stop() {
      clearInterval(timer);
      await renewal;
      if (failure !== null) throw failure.error;
    },
  };
};

const runSweep = async (name: string, fn: () => Promise<unknown>): Promise<boolean> => {
  try {
    await fn();
    return true;
  } catch (err) {
    console.error(`[scheduled] ${name} failed`, err);
    return false;
  }
};

export const runScheduledMaintenance = async (
  runtimeLocation: string | null,
  backgroundScheduler: BackgroundScheduler,
  options?: ScheduledMaintenanceOptions,
): Promise<void> => {
  const nowMs = Date.now();
  const storageMaintenance = async (): Promise<void> => {
    const token = crypto.randomUUID();
    const maintenance = getRepo().scheduledMaintenance;
    if (!await maintenance.tryClaim(token, nowMs, nowMs - MAINTENANCE_CLAIM_TIMEOUT_MS)) return;
    const heartbeat = startMaintenanceHeartbeat(maintenance, token);
    const failures: unknown[] = [];
    const capture = (error: unknown): void => {
      if (!failures.includes(error)) failures.push(error);
    };
    try {
      await runSweep('expirations.sweep', () => sweepExpirations(nowMs));
      await heartbeat.assertOwned();
      await runSweep('upstreamResponsesState.sweep', () => sweepUpstreamResponsesState(nowMs));
      await heartbeat.assertOwned();
      await runSweep('spilledFiles.collect', () => collectSpilledFiles(nowMs));
      await heartbeat.assertOwned();
      await runSweep('imageCacheStore.sweepExpired', () => getImageCacheStore().sweepExpired(nowMs));
      await heartbeat.assertOwned();
      await runSweep('sessions.sweep', () => getRepo().sessions.deleteExpired(new Date(nowMs).toISOString()));
      await heartbeat.assertOwned();
      await runSweep('passkeyChallenges.sweep', () => getRepo().passkeyChallenges.deleteExpired(new Date(nowMs).toISOString()));
      await heartbeat.assertOwned();
      await runSweep('pluginStorage.sweepExpired', () => sweepExpiredPluginStorage(nowMs));
    } catch (error) {
      capture(error);
    }
    try {
      await heartbeat.stop();
    } catch (error) {
      capture(error);
    }
    try {
      await maintenance.release(token);
    } catch (error) {
      capture(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Scheduled maintenance failed');
  };
  await Promise.all([
    runSweep('upstreams.tasks', () => runUpstreamScheduledTasks(runtimeLocation, options?.withUpstreamKind)),
    runSweep('models.refresh', () => scheduleModelsCacheRefreshes(runtimeLocation, backgroundScheduler, options?.withUpstreamKind)),
    ...(options?.runPluginScheduledJob !== undefined
      ? [runSweep('plugins.jobs', () => runPluginScheduledJobs(runtimeLocation, options.runPluginScheduledJob!))]
      : []),
    storageMaintenance(),
  ]);
};

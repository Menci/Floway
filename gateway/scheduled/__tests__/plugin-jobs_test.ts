import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS,
  runPluginScheduledJobs,
  runScheduledMaintenance,
} from '../src/index.ts';
import { FileDumpStore, initDumpStore } from '@floway-dev/gateway-dump';
import {
  createPluginScheduledJobExecutor,
  initPluginServerLoader,
  PluginManager,
  PluginScheduledJobsRegistry,
  resetPluginServerLoaderForTesting,
  ScheduledJobsPluginDriver,
} from '@floway-dev/gateway-plugins';
import {
  createHostImport,
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginBaseContext,
  type PluginManifest,
  type PluginScheduledJobHandler,
} from '@floway-dev/gateway-plugins-shared';
import { initRepo, SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { initFileStore, initImageCacheStore } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';

const EMPTY_HOST_IMPORT = createHostImport({});

const packJobPlugin = (
  id: string,
  jobs: Array<{ id: string; intervalMs: number; description?: string }>,
): Uint8Array => {
  const manifest: PluginManifest = {
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id,
    name: id,
    version: '1.0.0',
    hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
    contributions: { scheduledJobs: jobs },
    server: { entry: 'server/index.mjs' },
  };
  return zipSync({
    'manifest.json': strToU8(JSON.stringify(manifest)),
    'server/index.mjs': strToU8('export default () => ({ setup() {} });\n'),
  });
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetPluginServerLoaderForTesting();
});

describe('runPluginScheduledJobs', () => {
  test('runs due jobs with scoped kv/files/signal/runtimeLocation, skips non-due jobs without activating lazy plugins, and clears rows on uninstall', async () => {
    const baseTime = Date.UTC(2026, 6, 23, 12, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const db = await createSqliteTestDb();
    const repo = new SqlRepo(db);
    initRepo(repo);
    const files = new MemoryFileStore();
    initFileStore(files);
    initImageCacheStore({ async get() { return null; }, async put() {}, async sweepExpired() {} });
    initDumpStore(new FileDumpStore(db, files));

    const loadSpy = vi.fn();
    const observedRuns: Array<{ location: string | null; count: number; aborted: boolean }> = [];
    initPluginServerLoader({
      loadServerModule: async ({ pluginId }) => {
        loadSpy(pluginId);
        return {
          setup: ctx => {
            const register = (ctx as PluginBaseContext & { registerScheduledJob: (id: string, fn: PluginScheduledJobHandler) => void }).registerScheduledJob;
            register(`${pluginId}:sync`, async jobCtx => {
              const count = await jobCtx.kv.increment('runs', 1);
              await jobCtx.files.put('last-location.txt', jobCtx.runtimeLocation ?? 'unknown');
              observedRuns.push({
                location: jobCtx.runtimeLocation,
                count,
                aborted: jobCtx.signal.aborted,
              });
            });
          },
        };
      },
      evictServerModule: async () => {},
    });

    const registry = new PluginScheduledJobsRegistry();
    const manager = new PluginManager([new ScheduledJobsPluginDriver(registry)], {
      hostImport: EMPTY_HOST_IMPORT,
      activationMode: 'lazy',
    });

    await manager.installOrUpdate(
      packJobPlugin('acme.alpha', [{ id: 'acme.alpha:sync', intervalMs: 60_000 }]),
      repo,
      files,
    );
    // Preflight loaded the module once during install; clear spy and verify cold isolate starts empty.
    loadSpy.mockClear();
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual([]);

    const runPluginScheduledJob = createPluginScheduledJobExecutor(manager, registry, () => ({ repo, fileStore: files }));

    // Tick 1: job is due -> lazily activates plugin and executes handler.
    await runScheduledMaintenance('LAX', () => {}, { runPluginScheduledJob });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(observedRuns).toEqual([{ location: 'LAX', count: 1, aborted: false }]);

    const jobRow = await repo.pluginScheduledJobs.get('acme.alpha', 'acme.alpha:sync');
    expect(jobRow).toEqual({
      pluginId: 'acme.alpha',
      jobId: 'acme.alpha:sync',
      lastRunAt: baseTime,
      lockedUntil: null,
      lastError: null,
    });
    expect((await repo.pluginStorage.kvGet('acme.alpha', 'runs', baseTime))?.valueJson).toBe('1');
    const storedFile = await repo.pluginStorage.fileGet('acme.alpha', 'last-location.txt', baseTime);
    expect(storedFile).not.toBeNull();
    expect(new TextDecoder().decode((await files.get(storedFile!.storageKey))!)).toBe('LAX');

    // Simulate cold isolate on next non-due tick: plugin must NOT be loaded or activated.
    manager.resetForTesting();
    loadSpy.mockClear();
    vi.setSystemTime(baseTime + 30_000);
    await runPluginScheduledJobs('SJC', runPluginScheduledJob);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual([]);
    expect(observedRuns).toHaveLength(1);

    // Advance to interval boundary -> activates and runs again.
    vi.setSystemTime(baseTime + 60_000);
    await runPluginScheduledJobs('SJC', runPluginScheduledJob);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(observedRuns).toEqual([
      { location: 'LAX', count: 1, aborted: false },
      { location: 'SJC', count: 2, aborted: false },
    ]);

    // Uninstalling removes persisted plugin_scheduled_jobs rows.
    await manager.uninstall('acme.alpha', repo, files);
    expect(await repo.pluginScheduledJobs.listByPlugin('acme.alpha')).toEqual([]);
  });

  test('lock blocks concurrent ticks, aborts signal after lock timeout, and isolates failing jobs from sibling jobs and disabled plugins', async () => {
    const baseTime = Date.UTC(2026, 6, 23, 13, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const db = await createSqliteTestDb();
    const repo = new SqlRepo(db);
    initRepo(repo);
    const files = new MemoryFileStore();
    initFileStore(files);

    let enterSlow!: () => void;
    let releaseSlow!: () => void;
    const slowEntered = new Promise<void>(resolve => { enterSlow = resolve; });
    const slowFinished = new Promise<void>(resolve => { releaseSlow = resolve; });
    let slowRuns = 0;
    let siblingRuns = 0;
    let disabledRuns = 0;
    let slowSignal: AbortSignal | null = null;

    initPluginServerLoader({
      loadServerModule: async ({ pluginId }) => ({
        setup: ctx => {
          const register = (ctx as PluginBaseContext & { registerScheduledJob: (id: string, fn: PluginScheduledJobHandler) => void }).registerScheduledJob;
          if (pluginId === 'acme.multi') {
            register('acme.multi:boom', () => {
              throw new Error('job boom');
            });
            register('acme.multi:slow', async jobCtx => {
              slowRuns += 1;
              slowSignal = jobCtx.signal;
              enterSlow();
              await slowFinished;
            });
            register('acme.multi:ok', () => {
              siblingRuns += 1;
            });
          } else if (pluginId === 'acme.off') {
            register('acme.off:noop', () => {
              disabledRuns += 1;
            });
          }
        },
      }),
      evictServerModule: async () => {},
    });

    const registry = new PluginScheduledJobsRegistry();
    const manager = new PluginManager([new ScheduledJobsPluginDriver(registry)], {
      hostImport: EMPTY_HOST_IMPORT,
      activationMode: 'eager',
    });

    await manager.installOrUpdate(
      packJobPlugin('acme.multi', [
        { id: 'acme.multi:boom', intervalMs: 60_000 },
        { id: 'acme.multi:slow', intervalMs: 60_000 },
        { id: 'acme.multi:ok', intervalMs: 10 * 60_000 },
      ]),
      repo,
      files,
    );
    await manager.installOrUpdate(
      packJobPlugin('acme.off', [{ id: 'acme.off:noop', intervalMs: 60_000 }]),
      repo,
      files,
    );
    await manager.setEnabled('acme.off', false, repo, files);

    const runPluginScheduledJob = createPluginScheduledJobExecutor(manager, registry, () => ({ repo, fileStore: files }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Start tick 1; boom fails first (isolated), then slow enters and holds the lock.
    const tick1 = runPluginScheduledJobs('TEST', runPluginScheduledJob);
    await slowEntered;

    // Concurrent tick 2 while slow holds its lock must NOT double-run boom or slow; ok is unclaimed so tick 2 claims ok.
    const tick2 = runPluginScheduledJobs('TEST', runPluginScheduledJob);
    await tick2;

    expect(slowRuns).toBe(1);
    expect(siblingRuns).toBe(1);
    expect(disabledRuns).toBe(0);
    expect(slowSignal!.aborted).toBe(false);

    // Advancing past lock duration aborts the slow job's AbortSignal.
    await vi.advanceTimersByTimeAsync(PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS);
    expect(slowSignal!.aborted).toBe(true);

    releaseSlow();
    await tick1;

    expect(slowRuns).toBe(1);
    expect(siblingRuns).toBe(1);
    expect(disabledRuns).toBe(0);
    expect(errorSpy).toHaveBeenCalledWith(
      '[scheduled] plugin job "acme.multi:boom" (acme.multi) failed',
      expect.objectContaining({ message: 'job boom' }),
    );

    const boomRow = await repo.pluginScheduledJobs.get('acme.multi', 'acme.multi:boom');
    expect(boomRow).toEqual({
      pluginId: 'acme.multi',
      jobId: 'acme.multi:boom',
      lastRunAt: baseTime,
      lockedUntil: null,
      lastError: 'job boom',
    });

    const okRow = await repo.pluginScheduledJobs.get('acme.multi', 'acme.multi:ok');
    expect(okRow).toEqual({
      pluginId: 'acme.multi',
      jobId: 'acme.multi:ok',
      lastRunAt: baseTime,
      lockedUntil: null,
      lastError: null,
    });
  });
});

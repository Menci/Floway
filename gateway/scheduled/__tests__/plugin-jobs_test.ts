import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { runScheduledMaintenance } from '../src/index.ts';
import {
  PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS,
  runPluginScheduledJobs,
} from '../src/plugin-jobs.ts';
import { FileDumpStore, initDumpStore } from '@floway-dev/gateway-dump';
import {
  initPluginServerLoader,
  PluginManager,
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

const insertPluginRecord = async (
  repo: SqlRepo,
  id: string,
  contributions: PluginManifest['contributions'],
): Promise<void> => {
  await repo.plugins.insert({
    id,
    name: id,
    version: '1.0.0',
    sha256: `sha-${id}`,
    archiveKey: `plugins/${id}.flwplg`,
    manifestJson: JSON.stringify({
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id,
      name: id,
      version: '1.0.0',
      hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
      contributions,
      server: { entry: 'server/index.mjs' },
    } satisfies PluginManifest),
    enabled: true,
    archiveIncompatible: false,
    archiveDiagnosticsJson: null,
    serverStatus: 'active',
    serverDiagnosticsJson: null,
    serverCompatFingerprint: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetPluginServerLoaderForTesting();
});

describe('runPluginScheduledJobs', () => {
  test('runs due jobs with scoped kv/files/signal/runtimeLocation and skips non-due jobs without activating lazy plugins', async () => {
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

    const driver = new ScheduledJobsPluginDriver();
    const manager = new PluginManager([driver], {
      hostImport: EMPTY_HOST_IMPORT,
      activationMode: 'lazy',
    });

    await manager.installOrUpdate(
      packJobPlugin('acme.alpha', [{ id: 'acme.alpha:sync', intervalMs: 60_000 }]),
      repo,
      files,
    );
    // Lazy install runs a one-time preflight load without activating the plugin.
    loadSpy.mockClear();
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual([]);

    const executePluginScheduledJob = driver.createExecutor(manager, () => ({ repo, fileStore: files }));

    await runScheduledMaintenance('LAX', () => {}, { executePluginScheduledJob });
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

    // Clear in-memory manager state while keeping DB rows to simulate a cold isolate.
    manager.resetForTesting();
    loadSpy.mockClear();
    const tryClaimSpy = vi.spyOn(repo.pluginScheduledJobs, 'tryClaim');
    vi.setSystemTime(baseTime + 30_000);
    await runPluginScheduledJobs('SJC', executePluginScheduledJob);
    expect(tryClaimSpy).not.toHaveBeenCalled();
    expect(loadSpy).not.toHaveBeenCalled();
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual([]);
    expect(observedRuns).toHaveLength(1);

    vi.setSystemTime(baseTime + 60_000);
    await runPluginScheduledJobs('SJC', executePluginScheduledJob);
    expect(tryClaimSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(observedRuns).toEqual([
      { location: 'LAX', count: 1, aborted: false },
      { location: 'SJC', count: 2, aborted: false },
    ]);
  });

  test('skips plugin_scheduled_jobs queries when no enabled plugin declares scheduledJobs', async () => {
    const db = await createSqliteTestDb();
    const repo = new SqlRepo(db);
    initRepo(repo);

    await insertPluginRecord(repo, 'acme.upstream-only', {
      upstreams: [{ kind: 'acme.upstream-only:u', displayName: 'U' }],
    });

    const listAllSpy = vi.spyOn(repo.pluginScheduledJobs, 'listAll');
    const executeSpy = vi.fn();

    await runPluginScheduledJobs('SJC', executeSpy);

    expect(listAllSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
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

    const driver = new ScheduledJobsPluginDriver();
    const manager = new PluginManager([driver], {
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

    const executePluginScheduledJob = driver.createExecutor(manager, () => ({ repo, fileStore: files }));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const tick1 = runPluginScheduledJobs('TEST', executePluginScheduledJob);
    await slowEntered;

    // Tick 1 has already finished boom and is paused holding slow's lock before reaching ok,
    // so concurrent tick 2 skips boom and slow and claims ok.
    const tick2 = runPluginScheduledJobs('TEST', executePluginScheduledJob);
    await tick2;

    expect(slowRuns).toBe(1);
    expect(siblingRuns).toBe(1);
    expect(disabledRuns).toBe(0);
    expect(slowSignal!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS);
    expect(slowSignal!.aborted).toBe(true);

    releaseSlow();
    await tick1;

    expect(slowRuns).toBe(1);
    expect(siblingRuns).toBe(1);
    expect(disabledRuns).toBe(0);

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

  test('lock_token fences stale Worker A markFinished after lock-expiry reclaim by Worker B', async () => {
    const baseTime = Date.UTC(2026, 6, 23, 14, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const db = await createSqliteTestDb();
    const repo = new SqlRepo(db);
    initRepo(repo);

    await insertPluginRecord(repo, 'acme.race', {
      scheduledJobs: [{ id: 'acme.race:sync', intervalMs: 60_000 }],
    });

    const markFinishedSpy = vi.spyOn(repo.pluginScheduledJobs, 'markFinished');
    let enterA!: () => void;
    let releaseA!: () => void;
    let enterB!: () => void;
    let releaseB!: () => void;
    const enteredA = new Promise<void>(resolve => { enterA = resolve; });
    const waitA = new Promise<void>(resolve => { releaseA = resolve; });
    const enteredB = new Promise<void>(resolve => { enterB = resolve; });
    const waitB = new Promise<void>(resolve => { releaseB = resolve; });
    let invocationCount = 0;

    const executeJob = async (): Promise<void> => {
      invocationCount += 1;
      if (invocationCount === 1) {
        enterA();
        await waitA;
        throw new Error('stale worker A failure');
      }
      enterB();
      await waitB;
    };

    vi.spyOn(console, 'error').mockImplementation(() => {});

    const tickA = runPluginScheduledJobs('A', executeJob);
    await enteredA;

    // Advance wall-clock past Worker A's lock expiry without firing A's local timer (simulating clock skew / stall).
    const reclaimTime = baseTime + PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS;
    vi.setSystemTime(reclaimTime);

    const tickB = runPluginScheduledJobs('B', executeJob);
    await enteredB;

    releaseA();
    await tickA;
    expect(await markFinishedSpy.mock.results[0]!.value).toBe(false);
    expect(await repo.pluginScheduledJobs.get('acme.race', 'acme.race:sync')).toEqual({
      pluginId: 'acme.race',
      jobId: 'acme.race:sync',
      lastRunAt: null,
      lockedUntil: reclaimTime + PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS,
      lastError: null,
    });

    const finishBTime = reclaimTime + 500;
    vi.setSystemTime(finishBTime);
    releaseB();
    await tickB;
    expect(await markFinishedSpy.mock.results[1]!.value).toBe(true);
    expect(await repo.pluginScheduledJobs.get('acme.race', 'acme.race:sync')).toEqual({
      pluginId: 'acme.race',
      jobId: 'acme.race:sync',
      lastRunAt: finishBTime,
      lockedUntil: null,
      lastError: null,
    });
  });

  test('cooperative early return on signal.aborted records the lock-timeout error consistently', async () => {
    const baseTime = Date.UTC(2026, 6, 23, 15, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const db = await createSqliteTestDb();
    const repo = new SqlRepo(db);
    initRepo(repo);

    await insertPluginRecord(repo, 'acme.coop', {
      scheduledJobs: [{ id: 'acme.coop:work', intervalMs: 60_000 }],
    });

    vi.spyOn(console, 'error').mockImplementation(() => {});

    // Even when a handler resolves synchronously inside its abort listener, timeoutPromise settles
    // Promise.race first so cooperative early returns consistently record the lock-timeout error.
    const tick = runPluginScheduledJobs('SJC', (_pluginId, _jobId, { signal }) => new Promise<void>(resolve => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    }));

    await vi.advanceTimersByTimeAsync(PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS);
    await tick;

    expect(await repo.pluginScheduledJobs.get('acme.coop', 'acme.coop:work')).toEqual({
      pluginId: 'acme.coop',
      jobId: 'acme.coop:work',
      lastRunAt: baseTime + PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS,
      lockedUntil: null,
      lastError: expect.stringMatching(/exceeded lock timeout/),
    });
  });

  test('uncooperative hung handler settles at lock timeout, swallows late rejection safely, and lets subsequent jobs/plugins run', async () => {
    const baseTime = Date.UTC(2026, 6, 23, 16, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const db = await createSqliteTestDb();
    const repo = new SqlRepo(db);
    initRepo(repo);
    const files = new MemoryFileStore();
    initFileStore(files);

    let rejectHung!: (err: Error) => void;
    const ranOrder: string[] = [];

    initPluginServerLoader({
      loadServerModule: async ({ pluginId }) => ({
        setup: ctx => {
          const register = (ctx as PluginBaseContext & { registerScheduledJob: (id: string, fn: PluginScheduledJobHandler) => void }).registerScheduledJob;
          if (pluginId === 'acme.a') {
            register('acme.a:hung', () => new Promise<void>((_resolve, reject) => {
              rejectHung = reject;
            }));
            register('acme.a:after-hung', () => {
              ranOrder.push('acme.a:after-hung');
            });
          } else if (pluginId === 'acme.b') {
            register('acme.b:next', () => {
              ranOrder.push('acme.b:next');
            });
          }
        },
      }),
      evictServerModule: async () => {},
    });

    const driver = new ScheduledJobsPluginDriver();
    const manager = new PluginManager([driver], {
      hostImport: EMPTY_HOST_IMPORT,
      activationMode: 'eager',
    });
    await manager.installOrUpdate(
      packJobPlugin('acme.a', [
        { id: 'acme.a:hung', intervalMs: 60_000 },
        { id: 'acme.a:after-hung', intervalMs: 60_000 },
      ]),
      repo,
      files,
    );
    await manager.installOrUpdate(
      packJobPlugin('acme.b', [{ id: 'acme.b:next', intervalMs: 60_000 }]),
      repo,
      files,
    );

    const executeJob = driver.createExecutor(manager, () => ({ repo, fileStore: files }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const tick = runPluginScheduledJobs('SJC', executeJob);
    await vi.advanceTimersByTimeAsync(PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS);
    await tick;

    expect(ranOrder).toEqual(['acme.a:after-hung', 'acme.b:next']);
    expect(await repo.pluginScheduledJobs.get('acme.a', 'acme.a:hung')).toEqual({
      pluginId: 'acme.a',
      jobId: 'acme.a:hung',
      lastRunAt: baseTime + PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS,
      lockedUntil: null,
      lastError: expect.stringMatching(/exceeded lock timeout/),
    });
    expect(await repo.pluginScheduledJobs.get('acme.b', 'acme.b:next')).toEqual({
      pluginId: 'acme.b',
      jobId: 'acme.b:next',
      lastRunAt: baseTime + PLUGIN_SCHEDULED_JOB_LOCK_DURATION_MS,
      lockedUntil: null,
      lastError: null,
    });

    const lateError = new Error('late abandoned failure');
    rejectHung(lateError);
    await vi.advanceTimersByTimeAsync(0);
    expect(errorSpy).toHaveBeenCalledWith(expect.any(String), lateError);
  });

  test('mid-tick uninstall of Plugin B while Plugin A is running skips Plugin B without resurrecting a row', async () => {
    const db = await createSqliteTestDb();
    const repo = new SqlRepo(db);
    initRepo(repo);
    const files = new MemoryFileStore();
    initFileStore(files);

    let enterPluginA!: () => void;
    let releasePluginA!: () => void;
    const pluginAEntered = new Promise<void>(resolve => { enterPluginA = resolve; });
    const pluginAReleased = new Promise<void>(resolve => { releasePluginA = resolve; });
    const executedJobs: string[] = [];

    initPluginServerLoader({
      loadServerModule: async ({ pluginId }) => ({
        setup: ctx => {
          const register = (ctx as PluginBaseContext & { registerScheduledJob: (id: string, fn: PluginScheduledJobHandler) => void }).registerScheduledJob;
          if (pluginId === 'acme.first') {
            register('acme.first:run', async () => {
              executedJobs.push('acme.first:run');
              enterPluginA();
              await pluginAReleased;
            });
          } else if (pluginId === 'acme.second') {
            register('acme.second:run', () => {
              executedJobs.push('acme.second:run');
            });
          }
        },
      }),
      evictServerModule: async () => {},
    });

    const driver = new ScheduledJobsPluginDriver();
    const manager = new PluginManager([driver], {
      hostImport: EMPTY_HOST_IMPORT,
      activationMode: 'eager',
    });
    await manager.installOrUpdate(
      packJobPlugin('acme.first', [{ id: 'acme.first:run', intervalMs: 60_000 }]),
      repo,
      files,
    );
    await manager.installOrUpdate(
      packJobPlugin('acme.second', [{ id: 'acme.second:run', intervalMs: 60_000 }]),
      repo,
      files,
    );

    const executeJob = driver.createExecutor(manager, () => ({ repo, fileStore: files }));

    const tick = runPluginScheduledJobs('SJC', executeJob);
    await pluginAEntered;

    await manager.uninstall('acme.second', repo, files);

    releasePluginA();
    await tick;

    expect(executedJobs).toEqual(['acme.first:run']);
    expect(await repo.pluginScheduledJobs.listByPlugin('acme.second')).toEqual([]);
  });
});

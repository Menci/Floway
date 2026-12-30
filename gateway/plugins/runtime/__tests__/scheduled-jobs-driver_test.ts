import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, test } from 'vitest';

import { PluginManager } from '../src/manager.ts';
import { ScheduledJobsPluginDriver } from '../src/scheduled-jobs-driver.ts';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
} from '../src/server-loader.ts';
import {
  createHostImport,
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginBaseContext,
  type PluginFileStore,
  type PluginKvStore,
  type PluginManifest,
  type PluginScheduledJobHandler,
  type PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { initFileStore } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';

const EMPTY_HOST_IMPORT = createHostImport({});

const makeManifest = (
  scheduledJobs: Array<{ id: string; intervalMs: number }>,
  id = 'acme.cron',
): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id,
  name: 'Acme Cron',
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: { scheduledJobs },
  server: { entry: 'server/index.mjs' },
});

const runSession = (
  driver: ScheduledJobsPluginDriver,
  pluginId: string,
  manifest: PluginManifest,
  calls: ReadonlyArray<readonly [unknown, unknown]>,
  mode: 'preflight' | 'activate',
) => {
  const session = driver.createSetupSession(pluginId, manifest);
  const ctx: PluginServerContext & Record<string, unknown> = {
    pluginId,
    kv: {} as PluginKvStore,
    files: {} as PluginFileStore,
  };
  session.attachContext(ctx);
  const register = ctx.registerScheduledJob as (id: unknown, handler: unknown) => void;
  for (const [id, handler] of calls) {
    register(id, handler);
  }
  return mode === 'activate' ? session.activate() : session.preflight();
};

afterEach(() => {
  resetPluginServerLoaderForTesting();
});

describe('ScheduledJobsPluginDriver', () => {
  test('preflights without mutating active handlers, activates handlers cleanly, and clears on deactivate', () => {
    const driver = new ScheduledJobsPluginDriver();
    const manifest = makeManifest([
      { id: 'acme.cron:sync', intervalMs: 60_000 },
    ]);
    const handler: PluginScheduledJobHandler = () => {};

    const preflight = runSession(driver, 'acme.cron', manifest, [['acme.cron:sync', handler]], 'preflight');
    expect(preflight).toEqual({
      hasDeclaredContributions: true,
      hasActiveContributions: true,
      hasErrors: false,
      overlayChanged: false,
      diagnostics: [],
    });
    expect(driver.getHandlerForTesting('acme.cron', 'acme.cron:sync')).toBeNull();

    const activated = runSession(driver, 'acme.cron', manifest, [['acme.cron:sync', handler]], 'activate');
    expect(activated).toEqual({
      hasDeclaredContributions: true,
      hasActiveContributions: true,
      hasErrors: false,
      overlayChanged: true,
      diagnostics: [],
    });
    expect(driver.getHandlerForTesting('acme.cron', 'acme.cron:sync')).toBe(handler);

    expect(driver.deactivate('acme.cron')).toBe(true);
    expect(driver.deactivate('acme.cron')).toBe(false);
    expect(driver.getHandlerForTesting('acme.cron', 'acme.cron:sync')).toBeNull();
  });

  test('reports SETUP_THROW diagnostics for undeclared, duplicate, invalid-id, non-function, and missing jobs', () => {
    const driver = new ScheduledJobsPluginDriver();
    const manifest = makeManifest([
      { id: 'acme.cron:one', intervalMs: 1_000 },
      { id: 'acme.cron:two', intervalMs: 2_000 },
    ]);
    const fn1: PluginScheduledJobHandler = () => {};
    const fn2: PluginScheduledJobHandler = () => {};

    const result = runSession(driver, 'acme.cron', manifest, [
      ['', fn1],
      ['acme.cron:undeclared', fn1],
      ['acme.cron:one', fn1],
      ['acme.cron:one', fn2],
      ['acme.cron:two', 'not-a-function'],
    ], 'activate');

    expect(result.hasDeclaredContributions).toBe(true);
    expect(result.hasActiveContributions).toBe(true);
    expect(result.hasErrors).toBe(true);
    expect(result.diagnostics.map(d => ({ code: d.code, detail: d.detail }))).toEqual([
      { code: 'SETUP_THROW', detail: '' },
      { code: 'SETUP_THROW', detail: 'acme.cron:undeclared' },
      { code: 'SETUP_THROW', detail: 'acme.cron:one' },
      { code: 'SETUP_THROW', detail: 'acme.cron:two' },
    ]);
    expect(driver.getHandlerForTesting('acme.cron', 'acme.cron:one')).toBe(fn1);
    expect(driver.getHandlerForTesting('acme.cron', 'acme.cron:two')).toBeNull();

    const missing = runSession(driver, 'acme.cron', manifest, [], 'preflight');
    expect(missing.hasActiveContributions).toBe(false);
    expect(missing.hasErrors).toBe(true);
    expect(missing.diagnostics.map(d => d.detail)).toEqual(['acme.cron:one', 'acme.cron:two']);
  });

  test('resolveMatchingPluginIds matches only scheduledJobs requirements', async () => {
    const driver = new ScheduledJobsPluginDriver();
    const repo = new InMemoryRepo();
    const entries = [
      { id: 'acme.a', manifest: makeManifest([{ id: 'acme.a:job1', intervalMs: 1_000 }], 'acme.a') },
      { id: 'acme.b', manifest: makeManifest([{ id: 'acme.b:job2', intervalMs: 1_000 }], 'acme.b') },
    ];

    expect(await driver.resolveMatchingPluginIds(entries, repo, undefined)).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(entries, repo, { upstreams: ['acme.a:job1'] })).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(entries, repo, { scheduledJobs: [] })).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(entries, repo, { scheduledJobs: ['acme.b:job2'] })).toEqual(['acme.b']);
  });

  test('createExecutor lazily activates the owning plugin with scoped kv/files and throws when handler is missing', async () => {
    const repo = new InMemoryRepo();
    const fileStore = new MemoryFileStore();
    initRepo(repo);
    initFileStore(fileStore);

    const driver = new ScheduledJobsPluginDriver();
    const received: string[] = [];

    initPluginServerLoader({
      loadServerModule: async ({ pluginId }) => ({
        setup: ctx => {
          const reg = (ctx as PluginBaseContext & { registerScheduledJob: (id: string, fn: PluginScheduledJobHandler) => void }).registerScheduledJob;
          if (pluginId === 'acme.cron') {
            reg('acme.cron:tick', async jobCtx => {
              const count = await jobCtx.kv.increment('ticks', 1);
              await jobCtx.files.put('tick.txt', `${count}`);
              received.push(`${jobCtx.pluginId}:${jobCtx.runtimeLocation ?? 'none'}:${count}`);
            });
          }
        },
      }),
      evictServerModule: async () => {},
    });

    const manager = new PluginManager([driver], {
      hostImport: EMPTY_HOST_IMPORT,
      activationMode: 'lazy',
    });

    const manifest = makeManifest([{ id: 'acme.cron:tick', intervalMs: 5_000 }]);
    const archiveBytes = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      'server/index.mjs': strToU8('export default () => ({ setup() {} });\n'),
    });
    await manager.installOrUpdate(archiveBytes, repo, fileStore);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual([]);

    const execute = driver.createExecutor(manager, { repo, fileStore });
    const invocation = {
      signal: new AbortController().signal,
      runtimeLocation: 'SJC',
    };

    await execute('acme.cron', 'acme.cron:tick', invocation);
    expect(received).toEqual(['acme.cron:SJC:1']);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual(['acme.cron']);
    expect((await repo.pluginStorage.kvGet('acme.cron', 'ticks', Date.now()))?.valueJson).toBe('1');
    expect(await repo.pluginStorage.fileGet('acme.cron', 'tick.txt', Date.now())).not.toBeNull();

    await expect(execute('acme.cron', 'acme.cron:unregistered', invocation)).rejects.toThrow(Error);
  });
});

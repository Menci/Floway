import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { PluginManager } from '../src/manager.ts';
import {
  createPluginScheduledJobExecutor,
  PluginScheduledJobsRegistry,
  ScheduledJobsPluginDriver,
} from '../src/scheduled-jobs-driver.ts';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
} from '../src/server-loader.ts';
import {
  createHostImport,
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginBaseContext,
  type PluginManifest,
  type PluginScheduledJobContext,
  type PluginScheduledJobHandler,
} from '@floway-dev/gateway-plugins-shared';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { MemoryFileStore } from '@floway-dev/test-utils';

const EMPTY_HOST_IMPORT = createHostImport({});

const makeManifest = (
  scheduledJobs: Array<{ id: string; intervalMs: number; description?: string }>,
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
  const ctx: Record<string, unknown> = { pluginId };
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
  test('preflights without mutating registry, activates handlers cleanly, and clears on deactivate', async () => {
    const registry = new PluginScheduledJobsRegistry();
    const driver = new ScheduledJobsPluginDriver(registry);
    const manifest = makeManifest([
      { id: 'acme.cron:sync', intervalMs: 60_000, description: 'Sync state' },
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
    expect(registry.get('acme.cron', 'acme.cron:sync')).toBeNull();

    const activated = runSession(driver, 'acme.cron', manifest, [['acme.cron:sync', handler]], 'activate');
    expect(activated).toEqual({
      hasDeclaredContributions: true,
      hasActiveContributions: true,
      hasErrors: false,
      overlayChanged: true,
      diagnostics: [],
    });
    expect(registry.get('acme.cron', 'acme.cron:sync')).toBe(handler);
    expect(registry.listJobIds('acme.cron')).toEqual(['acme.cron:sync']);

    // Re-activating the identical handler reports overlayChanged: false.
    const unchanged = runSession(driver, 'acme.cron', manifest, [['acme.cron:sync', handler]], 'activate');
    expect(unchanged.overlayChanged).toBe(false);

    expect(await driver.inspectUsage(new Map([['acme.cron', manifest]]))).toEqual(
      new Map([['acme.cron', []]]),
    );
    expect(driver.validateUpdate()).toEqual({ ok: true });

    expect(driver.deactivate('acme.cron')).toBe(true);
    expect(driver.deactivate('acme.cron')).toBe(false);
    expect(registry.get('acme.cron', 'acme.cron:sync')).toBeNull();
  });

  test('reports SETUP_THROW diagnostics for undeclared, duplicate, invalid-id, non-function, and missing jobs', () => {
    const registry = new PluginScheduledJobsRegistry();
    const driver = new ScheduledJobsPluginDriver(registry);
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
    // First valid registration for `one` stays active; invalid `two` is omitted without duplicate missing diagnostic.
    expect(registry.get('acme.cron', 'acme.cron:one')).toBe(fn1);
    expect(registry.get('acme.cron', 'acme.cron:two')).toBeNull();

    const missing = runSession(driver, 'acme.cron', manifest, [], 'preflight');
    expect(missing.hasActiveContributions).toBe(false);
    expect(missing.hasErrors).toBe(true);
    expect(missing.diagnostics.map(d => d.detail)).toEqual(['acme.cron:one', 'acme.cron:two']);
  });

  test('resolveMatchingPluginIds matches only scheduledJobs requirements', async () => {
    const driver = new ScheduledJobsPluginDriver(new PluginScheduledJobsRegistry());
    const entries = [
      { id: 'acme.a', manifest: makeManifest([{ id: 'acme.a:job1', intervalMs: 1_000 }], 'acme.a') },
      { id: 'acme.b', manifest: makeManifest([{ id: 'acme.b:job2', intervalMs: 1_000 }], 'acme.b') },
    ];

    expect(await driver.resolveMatchingPluginIds(entries, {}, undefined)).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(entries, {}, { upstreams: ['acme.a:job1'] })).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(entries, {}, { scheduledJobs: [] })).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(entries, {}, { scheduledJobs: ['acme.b:job2'] })).toEqual(['acme.b']);
  });

  test('createPluginScheduledJobExecutor lazily activates the owning plugin and throws when handler is missing', async () => {
    const repo = new InMemoryRepo();
    const fileStore = new MemoryFileStore();
    const registry = new PluginScheduledJobsRegistry();
    const driver = new ScheduledJobsPluginDriver(registry);
    const received: string[] = [];

    initPluginServerLoader({
      loadServerModule: async ({ pluginId }) => ({
        setup: ctx => {
          const reg = (ctx as PluginBaseContext & { registerScheduledJob: (id: string, fn: PluginScheduledJobHandler) => void }).registerScheduledJob;
          if (pluginId === 'acme.cron') {
            reg('acme.cron:tick', jobCtx => {
              received.push(`${pluginId}:${jobCtx.runtimeLocation ?? 'none'}`);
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

    const execute = createPluginScheduledJobExecutor(manager, registry, () => ({ repo, fileStore }));
    const stubCtx = {
      signal: new AbortController().signal,
      runtimeLocation: 'SJC',
      kv: {} as PluginScheduledJobContext['kv'],
      files: {} as PluginScheduledJobContext['files'],
    };

    await execute('acme.cron', 'acme.cron:tick', stubCtx);
    expect(received).toEqual(['acme.cron:SJC']);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual(['acme.cron']);

    const warnSpy = vi.fn();
    await expect(execute('acme.cron', 'acme.cron:unregistered', stubCtx)).rejects.toThrow(
      /not registered on the active server runtime/,
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

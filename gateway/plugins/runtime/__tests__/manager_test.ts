import { strFromU8, strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  PluginContributionDriver,
  PluginManifestEntry,
} from '../src/contribution-driver.ts';
import { PluginManager, PluginOperationError } from '../src/manager.ts';
import { ScheduledJobsPluginDriver } from '../src/scheduled-jobs-driver.ts';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
  type PluginServerLoader,
} from '../src/server-loader.ts';
import {
  computeServerCompatFingerprint,
  createHostImport,
  HOST_COMPAT_TABLE,
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  pluginManifestSchema,
  resolvePluginLocalizedText,
  type HostCompatTable,
  type PluginLeaseRequirements,
  type PluginManifest,
  type PluginServerContext,
  type PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { initFileStore } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';

interface FakePluginContext extends PluginServerContext {
  readonly registerItem: (kind: string) => void;
}

class FakeContributionDriver implements PluginContributionDriver {
  readonly type = 'upstreams' as const;
  readonly activeByKind = new Map<string, string>();
  readonly commitChanges = vi.fn<() => void>();

  async inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
    repo: InMemoryRepo,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    const usageByPluginId = new Map<string, PluginUsageRef[]>();
    const pluginIdsByKind = new Map<string, string[]>();
    for (const [pluginId, manifest] of manifests) {
      usageByPluginId.set(pluginId, []);
      for (const entry of manifest.contributions.upstreams ?? []) {
        let owners = pluginIdsByKind.get(entry.kind);
        if (owners === undefined) {
          owners = [];
          pluginIdsByKind.set(entry.kind, owners);
        }
        owners.push(pluginId);
      }
    }

    if (pluginIdsByKind.size === 0) return usageByPluginId;

    const upstreams = await repo.upstreams.listMeta();
    for (const upstream of upstreams) {
      const owners = pluginIdsByKind.get(upstream.kind);
      if (owners === undefined) continue;
      const ref: PluginUsageRef = {
        contributionType: 'upstream',
        contributionId: upstream.kind,
        resourceId: upstream.id,
        resourceName: upstream.name,
      };
      for (const pluginId of owners) {
        usageByPluginId.get(pluginId)!.push(ref);
      }
    }
    return usageByPluginId;
  }

  validateUpdate(
    nextManifest: PluginManifest,
    usage: readonly PluginUsageRef[],
  ) {
    const nextKinds = new Set((nextManifest.contributions.upstreams ?? []).map(entry => entry.kind));
    const orphaned = usage.filter(ref => ref.contributionType === 'upstream' && !nextKinds.has(ref.contributionId));
    if (orphaned.length === 0) return { ok: true as const };
    return {
      ok: false as const,
      error: `Update removes upstream kind(s) still in use: ${orphaned.map(ref => ref.contributionId).join(', ')}`,
      inUse: orphaned,
    };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const registered: string[] = [];
    const declaredKinds = (manifest.contributions.upstreams ?? []).map(entry => entry.kind);

    const buildSummary = (apply: boolean): ContributionActivationSummary => {
      const valid = registered.filter(kind => declaredKinds.includes(kind));
      const diagnostics = declaredKinds
        .filter(kind => !valid.includes(kind))
        .map(kind => ({
          side: 'server' as const,
          severity: 'error' as const,
          code: 'SETUP_THROW' as const,
          message: `Missing registration for "${kind}"`,
          detail: kind,
        }));
      let overlayChanged = false;
      if (apply) {
        overlayChanged = this.deactivate(pluginId);
        for (const kind of valid) {
          this.activeByKind.set(kind, pluginId);
          overlayChanged = true;
        }
      }
      return {
        hasDeclaredContributions: declaredKinds.length > 0,
        hasActiveContributions: valid.length > 0,
        hasErrors: diagnostics.length > 0,
        overlayChanged,
        diagnostics,
      };
    };

    return {
      attachContext(ctx) {
        ctx.registerItem = (kind: string) => {
          registered.push(kind);
        };
      },
      preflight: () => buildSummary(false),
      activate: () => buildSummary(true),
    };
  }

  deactivate(pluginId: string): boolean {
    let changed = false;
    for (const [kind, owner] of [...this.activeByKind.entries()]) {
      if (owner === pluginId) {
        this.activeByKind.delete(kind);
        changed = true;
      }
    }
    return changed;
  }

  async resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    repo: InMemoryRepo,
    requirements?: PluginLeaseRequirements,
  ): Promise<readonly string[]> {
    let targetKinds: ReadonlySet<string>;
    if (requirements !== undefined) {
      const requested = requirements[this.type];
      if (requested === undefined || requested.length === 0) return [];
      targetKinds = new Set(requested);
    } else {
      const upstreams = await repo.upstreams.listMeta();
      if (upstreams.length === 0) return [];
      targetKinds = new Set(upstreams.map(upstream => upstream.kind));
    }
    const matching: string[] = [];
    for (const record of records) {
      const declared = record.manifest.contributions.upstreams ?? [];
      if (declared.some(entry => targetKinds.has(entry.kind))) {
        matching.push(record.id);
      }
    }
    return matching;
  }
}

const packArchive = (manifest: PluginManifest, extraFiles: Record<string, string> = {}): Uint8Array => {
  const files: Record<string, Uint8Array> = {
    'manifest.json': strToU8(JSON.stringify(manifest)),
  };
  if (manifest.server !== undefined) {
    files[manifest.server.entry] = strToU8(
      extraFiles[manifest.server.entry] ?? 'export default () => ({ setup() {} });',
    );
  }
  if (manifest.web !== undefined) {
    files[manifest.web.entry] = strToU8(
      extraFiles[manifest.web.entry] ?? 'export default () => ({ setup() {} });',
    );
    for (const style of manifest.web.styles ?? []) {
      files[style] = strToU8(extraFiles[style] ?? '.plugin { color: blue; }');
    }
    for (const localePath of Object.values(manifest.web.locales ?? {})) {
      files[localePath] = strToU8(extraFiles[localePath] ?? JSON.stringify({ hello: 'world' }));
    }
  }
  for (const [path, content] of Object.entries(extraFiles)) {
    if (!(path in files)) files[path] = strToU8(content);
  }
  return zipSync(files);
};

const makeManifest = (overrides: Partial<PluginManifest> = {}): PluginManifest => {
  const id = overrides.id ?? 'acme-plugin';
  return {
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id,
    name: 'Acme Plugin',
    version: '1.0.0',
    hostCompat: {
      hostContractEpoch: HOST_CONTRACT_EPOCH,
    },
    contributions: {
      upstreams: [{ kind: `${id}:acme`, displayName: 'Acme' }],
    },
    server: { entry: 'server/index.mjs' },
    web: {
      entry: 'web/index.mjs',
      styles: ['web/styles.css'],
      locales: { en: 'web/locales/en.json' },
    },
    ...overrides,
  };
};

const createInMemoryLoader = (
  handlers: Readonly<Record<string, (ctx: FakePluginContext) => void | Promise<void>>>,
  evictSpy?: (pluginId: string, sha256: string) => void,
): PluginServerLoader => ({
  loadServerModule({ pluginId, source }) {
    if (source.includes('__SETUP_THROW__')) {
      return Promise.resolve({
        setup() {
          throw new Error('synthetic setup crash');
        },
      });
    }
    const handler = handlers[pluginId];
    return Promise.resolve({
      setup(ctx) {
        return handler?.(ctx as FakePluginContext);
      },
    });
  },
  evictServerModule: evictSpy ?? (() => {}),
});

const EMPTY_HOST_IMPORT = createHostImport({});

const buildTestAssetUrl = (pluginId: string, sha256: string, assetPath: string): string =>
  `/assets/${pluginId}/${sha256}/${assetPath}`;

describe('PluginManager', () => {
  let repo: InMemoryRepo;
  let fileStore: MemoryFileStore;
  let driver: FakeContributionDriver;
  let evictSpy: ReturnType<typeof vi.fn<(pluginId: string, sha256: string) => void>>;
  let manager: PluginManager;

  beforeEach(() => {
    driver = new FakeContributionDriver();
    evictSpy = vi.fn<(pluginId: string, sha256: string) => void>();
    repo = new InMemoryRepo();
    fileStore = new MemoryFileStore();
    manager = new PluginManager([driver], { hostImport: EMPTY_HOST_IMPORT });
    initPluginServerLoader(createInMemoryLoader({
      'acme-plugin': ctx => ctx.registerItem('acme-plugin:acme'),
      'beta-plugin': ctx => ctx.registerItem('beta-plugin:beta'),
      'gamma-plugin': ctx => ctx.registerItem('gamma-plugin:gamma'),
      'delta-plugin': ctx => ctx.registerItem('delta-plugin:delta'),
      'healthy-plugin': ctx => ctx.registerItem('healthy-plugin:healthy'),
      'dl-plugin': ctx => ctx.registerItem('dl-plugin:acme'),
    }, evictSpy));
  });

  afterEach(() => {
    manager.resetForTesting();
    resetPluginServerLoaderForTesting();
  });

  test('validateArchive runs dry-run preflight without mutating live driver state or DB', async () => {
    const bytes = packArchive(makeManifest());
    const report = await manager.validateArchive(bytes, repo);

    expect(report.id).toBe('acme-plugin');
    expect(report.status).toBe('active');
    expect(report.serverStatus).toBe('active');
    expect(report.webStatus).toBe('compatible');
    expect(driver.activeByKind.has('acme-plugin:acme')).toBe(false);
    expect(await repo.plugins.list()).toEqual([]);
  });

  test('installOrUpdate throws loudly when server loader is uninitialized, handles idempotent create/update, web runtime without upstreams query, and gates disabled/incompatible assets', async () => {
    const bytes = packArchive(makeManifest());

    resetPluginServerLoaderForTesting();
    await expect(manager.installOrUpdate(bytes, repo, fileStore)).rejects.toThrow(/PluginServerLoader not initialized/);
    initPluginServerLoader(createInMemoryLoader({
      'acme-plugin': ctx => ctx.registerItem('acme-plugin:acme'),
    }, evictSpy));

    const first = await manager.installOrUpdate(bytes, repo, fileStore);
    expect(first.created).toBe(true);
    expect(first.report.status).toBe('active');
    expect(driver.activeByKind.get('acme-plugin:acme')).toBe('acme-plugin');

    const second = await manager.installOrUpdate(bytes, repo, fileStore);
    expect(second.created).toBe(false);
    expect(second.report.status).toBe('active');
    expect(await fileStore.get(`plugins/acme-plugin/${first.report.sha256}.flwplg`)).not.toBeNull();
    expect(evictSpy).not.toHaveBeenCalled();

    const listMetaSpy = vi.spyOn(repo.upstreams, 'listMeta');
    const webRuntime = await manager.getWebRuntimeResponse(repo, buildTestAssetUrl);
    expect(listMetaSpy).not.toHaveBeenCalled();
    expect(webRuntime.plugins).toHaveLength(1);
    expect(webRuntime.plugins[0]!.serverStatus).toBe('active');
    expect(webRuntime.plugins[0]!.entryUrl).toBe(`/assets/acme-plugin/${first.report.sha256}/web/index.mjs`);
    expect(webRuntime.plugins[0]!.styleUrls).toEqual([`/assets/acme-plugin/${first.report.sha256}/web/styles.css`]);
    expect(webRuntime.plugins[0]!.localeUrls).toEqual({
      en: `/assets/acme-plugin/${first.report.sha256}/web/locales/en.json`,
    });

    const webEntry = await manager.readWebAsset('acme-plugin', first.report.sha256, 'web/index.mjs', repo, fileStore);
    expect(webEntry).not.toBeNull();
    expect(strFromU8(webEntry!)).toContain('export default');
    expect(await manager.readWebAsset('acme-plugin', first.report.sha256, 'server/index.mjs', repo, fileStore)).toBeNull();
    expect(await manager.readWebAsset('acme-plugin', '0'.repeat(64), 'web/index.mjs', repo, fileStore)).toBeNull();

    await manager.setEnabled('acme-plugin', false, repo, fileStore);
    expect(await manager.readWebAsset('acme-plugin', first.report.sha256, 'web/index.mjs', repo, fileStore)).toBeNull();
  });

  test('installOrUpdate stores incompatible archives without executing disallowed code, and rejects corrupt archives with invalid-archive', async () => {
    await expect(manager.installOrUpdate(strToU8('not-a-zip'), repo, fileStore)).rejects.toMatchObject({
      name: 'PluginOperationError',
      code: 'invalid-archive',
    });

    const loadSpy = vi.fn(() => Promise.resolve({ setup() {} }));
    initPluginServerLoader({ loadServerModule: loadSpy, evictServerModule() {} });

    const disallowedBytes = packArchive(makeManifest({ id: 'bad-import-plugin' }), {
      'server/index.mjs': `import fs from 'node:fs';\nexport default () => ({ setup() { void fs; } });`,
    });
    const incompatibleResult = await manager.installOrUpdate(disallowedBytes, repo, fileStore);
    expect(incompatibleResult.created).toBe(true);
    expect(incompatibleResult.report.status).toBe('incompatible');
    expect(incompatibleResult.report.serverStatus).toBe('incompatible');
    expect(incompatibleResult.report.diagnostics.some(d => d.code === 'DISALLOWED_IMPORT')).toBe(true);
    expect(loadSpy).not.toHaveBeenCalled();

    const stored = await repo.plugins.getById('bad-import-plugin');
    expect(stored?.archiveIncompatible).toBe(true);
    expect(stored?.archiveDiagnosticsJson).toContain('DISALLOWED_IMPORT');
    expect(stored?.serverStatus).toBeNull();
    expect(stored?.serverDiagnosticsJson).toBeNull();
    expect(stored?.serverCompatFingerprint).toBeNull();
    expect(await manager.readWebAsset('bad-import-plugin', incompatibleResult.report.sha256, 'web/index.mjs', repo, fileStore)).toBeNull();

    const coldManager = new PluginManager([new FakeContributionDriver()], { hostImport: EMPTY_HOST_IMPORT });
    const coldReports = await coldManager.listReports(repo);
    expect(coldReports[0]?.serverStatus).toBe('incompatible');
    expect(coldReports[0]?.webStatus).toBe('incompatible');
    expect(coldReports[0]?.diagnostics.some(d => d.code === 'DISALLOWED_IMPORT')).toBe(true);
  });

  test('enforces inUse 409 guard on uninstall and update, evicts old modules on upgrade/uninstall, and deletes DB row before deactivating runtime', async () => {
    const v1 = packArchive(makeManifest({ version: '1.0.0' }));
    const { report: installed } = await manager.installOrUpdate(v1, repo, fileStore);

    await saveUpstreamForTest(repo.upstreams, {
      id: 'up_acme',
      kind: 'acme-plugin:acme',
      name: 'Acme Primary',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      optionOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 100,
      config: { baseUrl: 'https://acme.example.com' },
      state: null,
    });

    let uninstallErr: unknown;
    try {
      await manager.uninstall('acme-plugin', repo, fileStore);
    } catch (error) {
      uninstallErr = error;
    }
    expect(uninstallErr).toBeInstanceOf(PluginOperationError);
    expect((uninstallErr as PluginOperationError).code).toBe('conflict');
    expect((uninstallErr as PluginOperationError).inUse).toHaveLength(1);

    const dropKindV2 = packArchive(makeManifest({
      version: '2.0.0',
      contributions: { upstreams: [{ kind: 'acme-plugin:acme-next', displayName: 'Acme Next' }] },
    }));
    await expect(manager.installOrUpdate(dropKindV2, repo, fileStore)).rejects.toMatchObject({
      code: 'conflict',
      inUse: [{
        contributionType: 'upstream',
        contributionId: 'acme-plugin:acme',
        resourceId: 'up_acme',
        resourceName: 'Acme Primary',
      }],
    });

    const keepKindV2 = packArchive(makeManifest({ version: '2.0.0' }), {
      'server/index.mjs': 'export default () => ({ setup() { /* v2 */ } });',
    });
    const { report: upgraded, created } = await manager.installOrUpdate(keepKindV2, repo, fileStore);
    expect(created).toBe(false);
    expect(upgraded.version).toBe('2.0.0');
    expect(upgraded.sha256).not.toBe(installed.sha256);
    expect(await fileStore.get(`plugins/acme-plugin/${installed.sha256}.flwplg`)).toBeNull();
    expect(await fileStore.get(`plugins/acme-plugin/${upgraded.sha256}.flwplg`)).not.toBeNull();
    expect(evictSpy).toHaveBeenCalledWith('acme-plugin', installed.sha256);

    const disabled = await manager.setEnabled('acme-plugin', false, repo, fileStore);
    expect(disabled.status).toBe('disabled');
    expect(driver.activeByKind.has('acme-plugin:acme')).toBe(false);

    const reenabled = await manager.setEnabled('acme-plugin', true, repo, fileStore);
    expect(reenabled.status).toBe('active');
    expect(driver.activeByKind.get('acme-plugin:acme')).toBe('acme-plugin');

    await repo.upstreams.delete('up_acme');
    await manager.uninstall('acme-plugin', repo, fileStore);
    expect(driver.activeByKind.has('acme-plugin:acme')).toBe(false);
    expect(await repo.plugins.getById('acme-plugin')).toBeNull();
    expect(evictSpy).toHaveBeenCalledWith('acme-plugin', upgraded.sha256);
  });

  test('reports incompatible epoch, missing symbol partial status, warning drift, and persisted server evaluation reconciliation / standby', async () => {
    const customTable: HostCompatTable = {
      hostContractEpoch: 2,
      packages: {
        '@floway-dev/upstream': { upstreamRegistry: 'hash-new' },
        '@floway-dev/upstream-web': { defineUpstreamWebRegistration: 'hash-web-new' },
      },
    };
    const compatManager = new PluginManager(
      [new FakeContributionDriver()],
      { hostImport: EMPTY_HOST_IMPORT, hostCompatTable: customTable },
    );

    const wrongEpoch = packArchive(makeManifest({
      id: 'epoch-old',
      hostCompat: { hostContractEpoch: 1 },
    }));
    const epochReport = await compatManager.validateArchive(wrongEpoch, repo);
    expect(epochReport.status).toBe('incompatible');
    expect(epochReport.diagnostics.some(d => d.code === 'CONTRACT_EPOCH_MISMATCH')).toBe(true);

    const partialBytes = packArchive(makeManifest({
      id: 'partial-compat',
      hostCompat: {
        hostContractEpoch: 2,
        server: { '@floway-dev/upstream': { removedSymbol: 'hash-old' } },
        web: { '@floway-dev/upstream-web': { defineUpstreamWebRegistration: 'hash-web-new' } },
      },
    }));
    const partialReport = await compatManager.validateArchive(partialBytes, repo);
    expect(partialReport.serverStatus).toBe('incompatible');
    expect(partialReport.webStatus).toBe('compatible');
    expect(partialReport.status).toBe('partial');
    expect(partialReport.diagnostics.some(d => d.code === 'MISSING_HOST_SYMBOL' && d.symbolName === 'removedSymbol')).toBe(true);

    const driftBytes = packArchive(makeManifest({
      id: 'acme-plugin',
      hostCompat: {
        hostContractEpoch: 2,
        server: { '@floway-dev/upstream': { upstreamRegistry: 'hash-old' } },
        web: { '@floway-dev/upstream-web': { defineUpstreamWebRegistration: 'hash-web-old' } },
      },
    }));
    const driftReport = await compatManager.validateArchive(driftBytes, repo);
    expect(driftReport.serverStatus).toBe('active');
    expect(driftReport.webStatus).toBe('warning');
    expect(driftReport.status).toBe('active');
    expect(driftReport.diagnostics.filter(d => d.code === 'HOST_SYMBOL_SIGNATURE_CHANGED')).toHaveLength(2);

    // Persisted server evaluation reconciliation: matching fingerprint uses persisted status;
    // mismatched fingerprint falls back to 'standby'.
    const manifest = makeManifest({ id: 'standby-plugin' });
    await repo.plugins.insert({
      id: 'standby-plugin',
      name: 'Standby Plugin',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      archiveKey: `plugins/standby-plugin/${'a'.repeat(64)}.flwplg`,
      manifestJson: JSON.stringify(manifest),
      enabled: true,
      archiveIncompatible: false,
      archiveDiagnosticsJson: null,
      serverStatus: 'active',
      serverDiagnosticsJson: null,
      serverCompatFingerprint: computeServerCompatFingerprint(manifest, HOST_COMPAT_TABLE),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const freshMatching = new PluginManager([new FakeContributionDriver()], { hostImport: EMPTY_HOST_IMPORT });
    expect((await freshMatching.listReports(repo))[0]?.serverStatus).toBe('active');

    await repo.plugins.updateEvaluation('standby-plugin', 'a'.repeat(64), {
      archiveIncompatible: false,
      archiveDiagnosticsJson: null,
      serverStatus: 'active',
      serverDiagnosticsJson: null,
      serverCompatFingerprint: 'stale-fingerprint',
    });
    expect((await freshMatching.listReports(repo))[0]?.serverStatus).toBe('standby');
  });

  test('loadAllEnabled isolates broken plugins, batches driver commits into a single commitChanges call, and persists server evaluations', async () => {
    const healthyManifest = makeManifest({
      id: 'healthy-plugin',
      contributions: { upstreams: [{ kind: 'healthy-plugin:healthy', displayName: 'Healthy' }] },
    });
    const healthyBytes = packArchive(healthyManifest);
    await fileStore.put('plugins/healthy-plugin/sha-healthy.flwplg', healthyBytes);
    await repo.plugins.insert({
      id: 'healthy-plugin',
      name: 'Healthy Plugin',
      version: '1.0.0',
      sha256: 'sha-healthy',
      archiveKey: 'plugins/healthy-plugin/sha-healthy.flwplg',
      manifestJson: JSON.stringify(healthyManifest),
      enabled: true,
      archiveIncompatible: false,
      archiveDiagnosticsJson: null,
      serverStatus: null,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const acmeManifest = makeManifest({
      id: 'acme-plugin',
      contributions: { upstreams: [{ kind: 'acme-plugin:acme', displayName: 'Acme' }] },
    });
    const acmeBytes = packArchive(acmeManifest);
    await fileStore.put('plugins/acme-plugin/sha-acme.flwplg', acmeBytes);
    await repo.plugins.insert({
      id: 'acme-plugin',
      name: 'Acme Plugin',
      version: '1.0.0',
      sha256: 'sha-acme',
      archiveKey: 'plugins/acme-plugin/sha-acme.flwplg',
      manifestJson: JSON.stringify(acmeManifest),
      enabled: true,
      archiveIncompatible: false,
      archiveDiagnosticsJson: null,
      serverStatus: null,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const { web: _omittedWeb, ...baseCrashing } = makeManifest({
      id: 'crashing-plugin',
      contributions: { upstreams: [{ kind: 'crashing-plugin:crasher', displayName: 'Crasher' }] },
    });
    const crashingManifest: PluginManifest = baseCrashing;
    const crashingBytes = packArchive(crashingManifest, {
      'server/index.mjs': '/* __SETUP_THROW__ */ export default () => ({ setup() {} });',
    });
    await fileStore.put('plugins/crashing-plugin/sha-crash.flwplg', crashingBytes);
    await repo.plugins.insert({
      id: 'crashing-plugin',
      name: 'Crashing Plugin',
      version: '1.0.0',
      sha256: 'sha-crash',
      archiveKey: 'plugins/crashing-plugin/sha-crash.flwplg',
      manifestJson: JSON.stringify(crashingManifest),
      enabled: true,
      archiveIncompatible: false,
      archiveDiagnosticsJson: null,
      serverStatus: null,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const disabledManifest = makeManifest({
      id: 'disabled-plugin',
      contributions: { upstreams: [{ kind: 'disabled-plugin:dormant', displayName: 'Dormant' }] },
    });
    await repo.plugins.insert({
      id: 'disabled-plugin',
      name: 'Disabled Plugin',
      version: '1.0.0',
      sha256: 'sha-disabled',
      archiveKey: 'plugins/disabled-plugin/sha-disabled.flwplg',
      manifestJson: JSON.stringify(disabledManifest),
      enabled: false,
      archiveIncompatible: false,
      archiveDiagnosticsJson: null,
      serverStatus: null,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const listMetaSpy = vi.spyOn(repo.upstreams, 'listMeta');
    const reports = await manager.loadAllEnabled(repo, fileStore);
    expect(reports).toHaveLength(4);
    expect(driver.commitChanges).toHaveBeenCalledTimes(1);
    expect(listMetaSpy).toHaveBeenCalledTimes(1);

    const byId = new Map(reports.map(r => [r.id, r]));
    expect(byId.get('healthy-plugin')?.status).toBe('active');
    expect(byId.get('acme-plugin')?.status).toBe('active');
    expect(driver.activeByKind.get('healthy-plugin:healthy')).toBe('healthy-plugin');
    expect(driver.activeByKind.get('acme-plugin:acme')).toBe('acme-plugin');

    expect(byId.get('crashing-plugin')?.serverStatus).toBe('failed');
    expect(byId.get('crashing-plugin')?.diagnostics.some(d => d.code === 'SETUP_THROW')).toBe(true);
    expect(driver.activeByKind.has('crashing-plugin:crasher')).toBe(false);
    expect((await repo.plugins.getById('crashing-plugin'))?.serverStatus).toBe('failed');
    expect((await repo.plugins.getById('healthy-plugin'))?.serverStatus).toBe('active');

    expect(byId.get('disabled-plugin')?.status).toBe('disabled');
    expect(driver.activeByKind.has('disabled-plugin:dormant')).toBe(false);
  });

  test('withPluginLease fast-paths eager mode, protects concurrent in-flight leases across 4 plugins with maxActiveServerPlugins: 2, and evicts idle excess on release', async () => {
    // 1. Eager mode fast-path performs zero DB queries and never calls resolveBindings.
    const listPluginsSpy = vi.spyOn(repo.plugins, 'list');
    const resolveBindingsSpy = vi.fn(() => ({ repo, fileStore }));
    const eagerResult = await manager.withPluginLease({ upstreams: ['acme-plugin:acme'] }, resolveBindingsSpy, async () => 'eager-ok');
    expect(eagerResult).toBe('eager-ok');
    expect(listPluginsSpy).not.toHaveBeenCalled();
    expect(resolveBindingsSpy).not.toHaveBeenCalled();
    listPluginsSpy.mockRestore();

    // 2. Lazy mode with maxActiveServerPlugins: 2.
    const lazyDriver = new FakeContributionDriver();
    const cappedManager = new PluginManager(
      [lazyDriver],
      { hostImport: EMPTY_HOST_IMPORT, activationMode: 'lazy', maxActiveServerPlugins: 2 },
    );

    const pluginKinds = [
      { id: 'acme-plugin', kind: 'acme-plugin:acme', displayName: 'Acme' },
      { id: 'beta-plugin', kind: 'beta-plugin:beta', displayName: 'Beta' },
      { id: 'gamma-plugin', kind: 'gamma-plugin:gamma', displayName: 'Gamma' },
      { id: 'delta-plugin', kind: 'delta-plugin:delta', displayName: 'Delta' },
    ] as const;

    for (const item of pluginKinds) {
      const bytes = packArchive(makeManifest({
        id: item.id,
        contributions: { upstreams: [{ kind: item.kind, displayName: item.displayName }] },
      }));
      const { report } = await cappedManager.installOrUpdate(bytes, repo, fileStore);
      expect(report.serverStatus).toBe('standby');
      expect(lazyDriver.activeByKind.has(item.kind)).toBe(false);
    }

    // Re-enabling in lazy mode persists server evaluation without activating overlay.
    await cappedManager.setEnabled('acme-plugin', false, repo, fileStore);
    const reenabled = await cappedManager.setEnabled('acme-plugin', true, repo, fileStore);
    expect(reenabled.serverStatus).toBe('standby');
    expect(lazyDriver.activeByKind.has('acme-plugin:acme')).toBe(false);
    expect((await repo.plugins.getById('acme-plugin'))?.serverStatus).toBe('active');

    // Hold concurrent leases on acme while requesting beta, gamma, delta:
    // acme must NEVER be evicted while its lease is active, and once leases
    // release, idle excess plugins are evicted immediately down to maxActiveServerPlugins (2).
    let releaseAcme!: () => void;
    const acmeBarrier = new Promise<void>(resolve => { releaseAcme = resolve; });
    let acmeAcquired!: () => void;
    const acmeReady = new Promise<void>(resolve => { acmeAcquired = resolve; });

    const acmeTask = cappedManager.withPluginLease({ upstreams: ['acme-plugin:acme'] }, () => ({ repo, fileStore }), async () => {
      expect(lazyDriver.activeByKind.has('acme-plugin:acme')).toBe(true);
      acmeAcquired();
      await acmeBarrier;
      expect(lazyDriver.activeByKind.has('acme-plugin:acme')).toBe(true);
      return 'acme-done';
    });

    await acmeReady;

    // Sequentially lease beta, gamma, delta while acme remains leased.
    for (const kind of ['beta-plugin:beta', 'gamma-plugin:gamma', 'delta-plugin:delta'] as const) {
      await cappedManager.withPluginLease({ upstreams: [kind] }, () => ({ repo, fileStore }), async () => {
        expect(lazyDriver.activeByKind.has('acme-plugin:acme')).toBe(true);
        expect(lazyDriver.activeByKind.has(kind)).toBe(true);
      });
      // After each non-acme lease releases, active plugins never exceed maxActiveServerPlugins (2)
      // and acme stays protected.
      expect(cappedManager.getActiveServerPluginIdsForTesting().length).toBeLessThanOrEqual(2);
      expect(lazyDriver.activeByKind.has('acme-plugin:acme')).toBe(true);
    }

    // Now hold BOTH acme and beta while activating gamma (temporarily 3 active > max 2).
    let releaseBeta!: () => void;
    const betaBarrier = new Promise<void>(resolve => { releaseBeta = resolve; });
    let betaAcquired!: () => void;
    const betaReady = new Promise<void>(resolve => { betaAcquired = resolve; });

    const betaTask = cappedManager.withPluginLease({ upstreams: ['beta-plugin:beta'] }, () => ({ repo, fileStore }), async () => {
      betaAcquired();
      await betaBarrier;
      expect(lazyDriver.activeByKind.has('beta-plugin:beta')).toBe(true);
      return 'beta-done';
    });
    await betaReady;

    let releaseGamma!: () => void;
    const gammaBarrier = new Promise<void>(resolve => { releaseGamma = resolve; });
    let gammaAcquired!: () => void;
    const gammaReady = new Promise<void>(resolve => { gammaAcquired = resolve; });

    const gammaTask = cappedManager.withPluginLease({ upstreams: ['gamma-plugin:gamma'] }, () => ({ repo, fileStore }), async () => {
      gammaAcquired();
      await gammaBarrier;
      expect(lazyDriver.activeByKind.has('gamma-plugin:gamma')).toBe(true);
      return 'gamma-done';
    });
    await gammaReady;

    expect(cappedManager.getActiveServerPluginIdsForTesting().toSorted()).toEqual([
      'acme-plugin',
      'beta-plugin',
      'gamma-plugin',
    ]);

    const commitsBeforeRelease = lazyDriver.commitChanges.mock.calls.length;
    releaseAcme();
    await expect(acmeTask).resolves.toBe('acme-done');
    // Releasing acme drops its lease to 0 while size (3) > max (2), evicting acme immediately.
    expect(cappedManager.getActiveServerPluginIdsForTesting().toSorted()).toEqual([
      'beta-plugin',
      'gamma-plugin',
    ]);
    expect(lazyDriver.activeByKind.has('acme-plugin:acme')).toBe(false);
    expect(lazyDriver.commitChanges.mock.calls.length).toBeGreaterThan(commitsBeforeRelease);

    releaseBeta();
    releaseGamma();
    await expect(betaTask).resolves.toBe('beta-done');
    await expect(gammaTask).resolves.toBe('gamma-done');

    cappedManager.resetForTesting();
  });

  test('readArchive returns stored archive bytes and filename, and validateArchive checks existing plugin upgrades automatically', async () => {
    const v1Manifest = makeManifest({ id: 'dl-plugin', version: '1.2.3' });
    const v1Bytes = packArchive(v1Manifest);
    await manager.installOrUpdate(v1Bytes, repo, fileStore);

    const downloaded = await manager.readArchive('dl-plugin', repo, fileStore);
    expect(downloaded).not.toBeNull();
    expect(downloaded?.filename).toBe('dl-plugin-1.2.3.flwplg');
    expect(downloaded?.bytes).toEqual(v1Bytes);
    expect(await manager.readArchive('missing-plugin', repo, fileStore)).toBeNull();

    await saveUpstreamForTest(repo.upstreams, {
      id: 'up_dl',
      kind: 'dl-plugin:acme',
      name: 'Acme In Use',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      optionOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 100,
      config: { baseUrl: 'https://acme.example.com' },
      state: null,
    });

    const droppedKindManifest = makeManifest({
      id: 'dl-plugin',
      version: '2.0.0',
      contributions: { upstreams: [{ kind: 'dl-plugin:other-kind', displayName: 'Other' }] },
    });
    const droppedKindBytes = packArchive(droppedKindManifest);
    await expect(manager.validateArchive(droppedKindBytes, repo)).rejects.toMatchObject({ code: 'conflict' });
  });

  test('loadAllEnabled and withPluginLease propagate host-level fatal errors directly', async () => {
    const manifest = makeManifest();
    const bytes = packArchive(manifest);
    const { report } = await manager.installOrUpdate(bytes, repo, fileStore);

    // 1. Uninitialized PluginServerLoader propagates out of loadAllEnabled.
    resetPluginServerLoaderForTesting();
    const freshEager = new PluginManager([new FakeContributionDriver()], { hostImport: EMPTY_HOST_IMPORT });
    await expect(freshEager.loadAllEnabled(repo, fileStore)).rejects.toThrow(/PluginServerLoader not initialized/);

    // 2. Host fileStore I/O error propagates out of withPluginLease.
    initPluginServerLoader(createInMemoryLoader({
      'acme-plugin': ctx => ctx.registerItem('acme-plugin:acme'),
    }, evictSpy));
    const freshLazy = new PluginManager([new FakeContributionDriver()], {
      hostImport: EMPTY_HOST_IMPORT,
      activationMode: 'lazy',
    });
    const getSpy = vi.spyOn(fileStore, 'get').mockRejectedValueOnce(new Error('EIO reading plugin archive'));
    try {
      await expect(
        freshLazy.withPluginLease({ upstreams: ['acme-plugin:acme'] }, () => ({ repo, fileStore }), async () => 'unreachable'),
      ).rejects.toThrow('EIO reading plugin archive');
    } finally {
      getSpy.mockRestore();
    }

    // Stored record keeps its original evaluation (was not overwritten with a crash fallback).
    expect((await repo.plugins.getById(report.id))?.serverStatus).toBe('active');
  });

  test('readWebAsset throws loudly when stored archive bytes are corrupt', async () => {
    const manifest = makeManifest();
    const bytes = packArchive(manifest);
    const { report } = await manager.installOrUpdate(bytes, repo, fileStore);
    const archiveKey = `plugins/${report.id}/${report.sha256}.flwplg`;

    await fileStore.put(archiveKey, strToU8('corrupt-zip-bytes'));
    const coldManager = new PluginManager([new FakeContributionDriver()], { hostImport: EMPTY_HOST_IMPORT });
    await expect(
      coldManager.readWebAsset(report.id, report.sha256, 'web/index.mjs', repo, fileStore),
    ).rejects.toThrow(`Stored plugin "${report.id}" archive "${archiveKey}" is corrupt`);
  });

  test('commitBatchedDrivers persists rolled-back failed evaluation to DB and propagates deactivation-only commit errors without retrying', async () => {
    const manifest = makeManifest();
    const bytes = packArchive(manifest);
    const { report } = await manager.installOrUpdate(bytes, repo, fileStore);

    // 1. Rollback syncs failed evaluation + diagnostic to DB so cold restarts stay consistent.
    const rollbackDriver = new FakeContributionDriver();
    rollbackDriver.commitChanges.mockImplementationOnce(() => {
      throw new Error('route table conflict');
    });
    const bootManager = new PluginManager([rollbackDriver], { hostImport: EMPTY_HOST_IMPORT });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const bootReports = await bootManager.loadAllEnabled(repo, fileStore);
      expect(bootReports).toHaveLength(1);
      expect(bootReports[0]?.serverStatus).toBe('failed');
      expect(bootReports[0]?.diagnostics).toContainEqual(expect.objectContaining({
        code: 'CONTRIBUTION_ACTIVATION_FAILED',
        detail: 'route table conflict',
      }));
      expect(rollbackDriver.commitChanges).toHaveBeenCalledTimes(2);
      expect(rollbackDriver.activeByKind.has('acme-plugin:acme')).toBe(false);

      const storedAfterRollback = await repo.plugins.getById(report.id);
      expect(storedAfterRollback?.serverStatus).toBe('failed');
      expect(storedAfterRollback?.serverDiagnosticsJson).toContain('CONTRIBUTION_ACTIVATION_FAILED');

      const coldManager = new PluginManager([new FakeContributionDriver()], { hostImport: EMPTY_HOST_IMPORT });
      const coldReports = await coldManager.listReports(repo);
      expect(coldReports[0]?.serverStatus).toBe('failed');
      expect(coldReports[0]?.diagnostics).toContainEqual(expect.objectContaining({
        code: 'CONTRIBUTION_ACTIVATION_FAILED',
      }));
    } finally {
      consoleSpy.mockRestore();
    }

    // 2. Deactivation-only commit failure propagates original error without calling commitChanges a second time.
    const deactDriver = new FakeContributionDriver();
    const deactManager = new PluginManager([deactDriver], { hostImport: EMPTY_HOST_IMPORT });
    await deactManager.loadAllEnabled(repo, fileStore);
    expect(deactDriver.activeByKind.get('acme-plugin:acme')).toBe('acme-plugin');

    await repo.plugins.setEnabled(report.id, false, new Date().toISOString());
    deactDriver.commitChanges.mockClear();
    deactDriver.commitChanges.mockImplementation(() => {
      throw new Error('deactivation commit boom');
    });

    await expect(deactManager.loadAllEnabled(repo, fileStore)).rejects.toThrow('deactivation commit boom');
    expect(deactDriver.commitChanges).toHaveBeenCalledTimes(1);
  });

  test('persistArchiveAndRecord preserves live archive on losing same-archive concurrent insert and logs cleanup failures', async () => {
    const manifest = makeManifest();
    const bytes = packArchive(manifest);
    const { report } = await manager.installOrUpdate(bytes, repo, fileStore);
    const archiveKey = `plugins/${report.id}/${report.sha256}.flwplg`;

    // 1. Losing concurrent writer sees getById() -> null initially, writes same archiveKey,
    //    then fails insert() because winner already committed the exact same archiveKey.
    const getByIdSpy = vi.spyOn(repo.plugins, 'getById')
      .mockResolvedValueOnce(null);
    const deleteKeysSpy = vi.spyOn(fileStore, 'deleteKeys');
    try {
      await expect(manager.installOrUpdate(bytes, repo, fileStore)).rejects.toMatchObject({
        name: 'PluginOperationError',
        code: 'conflict',
      });
      expect(deleteKeysSpy).not.toHaveBeenCalled();
      expect(await fileStore.get(archiveKey)).toEqual(bytes);
    } finally {
      getByIdSpy.mockRestore();
      deleteKeysSpy.mockRestore();
    }

    // 2. Different archiveKey failing insert cleans up orphan archive and logs cleanup errors without masking original error.
    const otherBytes = packArchive(makeManifest({ id: 'beta-plugin', version: '1.0.0' }));
    const insertSpy = vi.spyOn(repo.plugins, 'insert').mockRejectedValueOnce(new Error('DB write failed'));
    const deleteFailSpy = vi.spyOn(fileStore, 'deleteKeys').mockRejectedValueOnce(new Error('R2 delete failed'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(manager.installOrUpdate(otherBytes, repo, fileStore)).rejects.toThrow('DB write failed');
      expect(deleteFailSpy).toHaveBeenCalledTimes(1);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('failed to clean up uncommitted archive'),
        expect.objectContaining({ message: 'R2 delete failed' }),
      );
    } finally {
      insertSpy.mockRestore();
      deleteFailSpy.mockRestore();
      consoleSpy.mockRestore();
    }
  });

  test('caches parsed stored manifests by (pluginId, sha256) across repeated lazy leases and invalidates on update', async () => {
    const lazyDriver = new FakeContributionDriver();
    const lazyManager = new PluginManager([lazyDriver], {
      hostImport: EMPTY_HOST_IMPORT,
      activationMode: 'lazy',
    });

    const v1Bytes = packArchive(makeManifest({ id: 'acme-plugin', version: '1.0.0' }));
    await lazyManager.installOrUpdate(v1Bytes, repo, fileStore);

    const safeParseSpy = vi.spyOn(pluginManifestSchema, 'safeParse');
    try {
      for (let i = 0; i < 3; i += 1) {
        await lazyManager.withPluginLease(
          { upstreams: ['acme-plugin:acme'] },
          () => ({ repo, fileStore }),
          async () => {
            expect(lazyDriver.activeByKind.get('acme-plugin:acme')).toBe('acme-plugin');
          },
        );
      }
      // First lease parses twice: once for the stored manifest and once during cold-activation archive unpack.
      expect(safeParseSpy).toHaveBeenCalledTimes(2);

      const v2Bytes = packArchive(makeManifest({ id: 'acme-plugin', version: '2.0.0' }), {
        'server/index.mjs': 'export default () => ({ setup() { /* v2 */ } });',
      });
      await lazyManager.installOrUpdate(v2Bytes, repo, fileStore);
      safeParseSpy.mockClear();

      for (let i = 0; i < 3; i += 1) {
        await lazyManager.withPluginLease(
          { upstreams: ['acme-plugin:acme'] },
          () => ({ repo, fileStore }),
          async () => {
            expect(lazyDriver.activeByKind.get('acme-plugin:acme')).toBe('acme-plugin');
          },
        );
      }
      expect(safeParseSpy).toHaveBeenCalledTimes(2);
    } finally {
      safeParseSpy.mockRestore();
      lazyManager.resetForTesting();
    }
  });

  test('blocks storage I/O during both validateArchive and eager installOrUpdate setup(ctx), enables handles after activation, and cascades cleanup on uninstall', async () => {
    initRepo(repo);
    initFileStore(fileStore);

    let capturedAlpha: FakePluginContext | null = null;
    let capturedFailed: FakePluginContext | null = null;
    initPluginServerLoader(createInMemoryLoader({
      'alpha-storage': ctx => {
        capturedAlpha = ctx;
        ctx.registerItem('alpha-storage:alpha');
      },
      'eager-io-plugin': async ctx => {
        capturedFailed = ctx;
        ctx.registerItem('eager-io-plugin:eager');
        await ctx.kv.set('side-effect', true);
      },
    }, evictSpy));

    const alphaArchive = packArchive(makeManifest({
      id: 'alpha-storage',
      contributions: { upstreams: [{ kind: 'alpha-storage:alpha', displayName: 'Alpha' }] },
    }));
    const eagerIoArchive = packArchive(makeManifest({
      id: 'eager-io-plugin',
      contributions: { upstreams: [{ kind: 'eager-io-plugin:eager', displayName: 'Eager' }] },
    }));

    const validateOk = await manager.validateArchive(alphaArchive, repo);
    expect(validateOk.serverStatus).toBe('active');
    expect(capturedAlpha).not.toBeNull();
    await expect(capturedAlpha!.kv.get('any')).rejects.toThrow(Error);
    await expect(capturedAlpha!.files.get('any')).rejects.toThrow(Error);

    const validateBlocked = await manager.validateArchive(eagerIoArchive, repo);
    expect(validateBlocked.serverStatus).toBe('failed');
    expect(validateBlocked.diagnostics).toContainEqual(expect.objectContaining({
      code: 'SETUP_THROW',
    }));
    expect(await repo.pluginStorage.kvList('eager-io-plugin', { limit: 100 }, Date.now())).toEqual({
      items: [],
      nextCursor: null,
    });

    const installBlocked = await manager.installOrUpdate(eagerIoArchive, repo, fileStore);
    expect(installBlocked.report.serverStatus).toBe('failed');
    expect(installBlocked.report.diagnostics).toContainEqual(expect.objectContaining({
      code: 'SETUP_THROW',
    }));
    expect(await repo.pluginStorage.kvList('eager-io-plugin', { limit: 100 }, Date.now())).toEqual({
      items: [],
      nextCursor: null,
    });
    await expect(capturedFailed!.kv.set('late-side-effect', true)).rejects.toThrow(Error);
    await expect(capturedFailed!.files.put('late.txt', 'nope')).rejects.toThrow(Error);

    await manager.installOrUpdate(alphaArchive, repo, fileStore);
    await capturedAlpha!.kv.set('session', { ok: true });
    await capturedAlpha!.files.put('artifact.bin', new Uint8Array([1, 2, 3]));

    const alphaStoredFile = await repo.pluginStorage.fileGet('alpha-storage', 'artifact.bin', Date.now());
    expect(alphaStoredFile).not.toBeNull();
    const alphaBlobKey = alphaStoredFile!.storageKey;
    expect(await fileStore.get(alphaBlobKey)).toEqual(new Uint8Array([1, 2, 3]));

    const rollbackDriver = new FakeContributionDriver();
    rollbackDriver.commitChanges.mockImplementationOnce(() => {
      throw new Error('boot commit conflict');
    });
    const rollbackManager = new PluginManager([rollbackDriver], { hostImport: EMPTY_HOST_IMPORT });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      capturedAlpha = null;
      const bootReports = await rollbackManager.loadAllEnabled(repo, fileStore);
      expect(bootReports.find(r => r.id === 'alpha-storage')?.serverStatus).toBe('failed');
      expect(capturedAlpha).not.toBeNull();
      await expect(capturedAlpha!.kv.get('session')).rejects.toThrow(Error);
      await expect(capturedAlpha!.files.get('artifact.bin')).rejects.toThrow(Error);
    } finally {
      consoleSpy.mockRestore();
    }

    await manager.uninstall('alpha-storage', repo, fileStore);
    expect(await repo.pluginStorage.kvList('alpha-storage', { limit: 100 }, 0)).toEqual({ items: [], nextCursor: null });
    expect(await repo.pluginStorage.fileList('alpha-storage', { limit: 100 }, 0)).toEqual({ items: [], nextCursor: null });
    expect(await fileStore.get(alphaBlobKey)).toBeNull();
  });

  test('listServerPluginsWithContribution reads stored reports lazily and reconciles live host compatibility', async () => {
    const customTable: HostCompatTable = {
      hostContractEpoch: HOST_CONTRACT_EPOCH,
      packages: {
        '@floway-dev/upstream': { register: 'live-hash' },
      },
    };
    const lazyManager = new PluginManager([driver], {
      hostImport: createHostImport({ server: {} }),
      hostCompatTable: customTable,
      activationMode: 'lazy',
    });

    const insertStored = async (
      id: string,
      manifest: PluginManifest,
      overrides: Partial<{
        enabled: boolean;
        serverStatus: 'active' | 'incompatible' | 'failed' | null;
        serverCompatFingerprint: string | null;
      }> = {},
    ) => {
      await repo.plugins.insert({
        id,
        name: resolvePluginLocalizedText(manifest.name, 'en'),
        version: manifest.version,
        sha256: 'a'.repeat(64),
        archiveKey: `plugins/${id}/a.flwplg`,
        manifestJson: JSON.stringify(manifest),
        enabled: overrides.enabled ?? true,
        archiveIncompatible: false,
        archiveDiagnosticsJson: null,
        serverStatus: overrides.serverStatus === undefined ? null : overrides.serverStatus,
        serverDiagnosticsJson: null,
        serverCompatFingerprint: overrides.serverCompatFingerprint ?? null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    };

    const standbyName = { en: 'Standby Plugin', 'zh-Hans': '待机插件' };
    await insertStored('standby-plugin', makeManifest({
      id: 'standby-plugin',
      name: standbyName,
      contributions: { upstreams: [{ kind: 'standby-plugin:ok', displayName: 'Standby OK' }] },
      hostCompat: {
        hostContractEpoch: HOST_CONTRACT_EPOCH,
        server: { '@floway-dev/upstream': { register: 'live-hash' } },
      },
    }));
    await insertStored('disabled-plugin', makeManifest({
      id: 'disabled-plugin',
      contributions: { upstreams: [{ kind: 'disabled-plugin:off', displayName: 'Disabled' }] },
    }), { enabled: false });
    const failedManifest = makeManifest({
      id: 'failed-plugin',
      contributions: { upstreams: [{ kind: 'failed-plugin:err', displayName: 'Failed' }] },
    });
    await insertStored('failed-plugin', failedManifest, {
      serverStatus: 'failed',
      serverCompatFingerprint: computeServerCompatFingerprint(failedManifest, customTable),
    });
    await insertStored('drifted-plugin', makeManifest({
      id: 'drifted-plugin',
      contributions: { upstreams: [{ kind: 'drifted-plugin:stale', displayName: 'Drifted' }] },
      hostCompat: {
        hostContractEpoch: HOST_CONTRACT_EPOCH,
        server: { '@floway-dev/upstream': { removedSymbol: 'old-hash' } },
      },
    }), { serverStatus: 'active' });

    const available = await lazyManager.listServerPluginsWithContribution(repo, 'upstreams');
    expect(available).toEqual([
      { id: 'standby-plugin', name: standbyName },
    ]);
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);
  });

  test('delegates update pruning and uninstall cleanup to contribution drivers such as ScheduledJobsPluginDriver', async () => {
    const jobsManager = new PluginManager(
      [new FakeContributionDriver(), new ScheduledJobsPluginDriver()],
      { hostImport: EMPTY_HOST_IMPORT },
    );
    const v1Archive = packArchive(makeManifest({
      id: 'acme-jobs',
      version: '1.0.0',
      contributions: {
        upstreams: [{ kind: 'acme-jobs:acme', displayName: 'Acme' }],
        scheduledJobs: [
          { id: 'acme-jobs:keep', intervalMs: 60_000 },
          { id: 'acme-jobs:drop', intervalMs: 60_000 },
        ],
      },
    }));
    const v2Archive = packArchive(makeManifest({
      id: 'acme-jobs',
      version: '2.0.0',
      contributions: {
        upstreams: [{ kind: 'acme-jobs:acme', displayName: 'Acme' }],
        scheduledJobs: [
          { id: 'acme-jobs:keep', intervalMs: 60_000 },
        ],
      },
    }));

    initPluginServerLoader(createInMemoryLoader({
      'acme-jobs': ctx => {
        ctx.registerItem('acme-jobs:acme');
        const registerJob = (ctx as FakePluginContext & { registerScheduledJob: (id: string, fn: () => void) => void }).registerScheduledJob;
        registerJob('acme-jobs:keep', () => {});
        registerJob('acme-jobs:drop', () => {});
      },
    }, evictSpy));

    await jobsManager.installOrUpdate(v1Archive, repo, fileStore);
    await repo.pluginScheduledJobs.tryClaim('acme-jobs', 'acme-jobs:keep', 'tok-keep', 1_000, 2_000, 60_000);
    await repo.pluginScheduledJobs.markFinished('acme-jobs', 'acme-jobs:keep', 'tok-keep', 1_200, null);
    await repo.pluginScheduledJobs.tryClaim('acme-jobs', 'acme-jobs:drop', 'tok-drop', 1_000, 2_000, 60_000);
    await repo.pluginScheduledJobs.markFinished('acme-jobs', 'acme-jobs:drop', 'tok-drop', 1_300, null);

    initPluginServerLoader(createInMemoryLoader({
      'acme-jobs': ctx => {
        ctx.registerItem('acme-jobs:acme');
        const registerJob = (ctx as FakePluginContext & { registerScheduledJob: (id: string, fn: () => void) => void }).registerScheduledJob;
        registerJob('acme-jobs:keep', () => {});
      },
    }, evictSpy));

    await jobsManager.installOrUpdate(v2Archive, repo, fileStore);
    expect((await repo.pluginScheduledJobs.listAll()).filter(row => row.pluginId === 'acme-jobs')).toEqual([
      {
        pluginId: 'acme-jobs',
        jobId: 'acme-jobs:keep',
        lastRunAt: 1_200,
        lockedUntil: null,
        lastError: null,
      },
    ]);

    await jobsManager.uninstall('acme-jobs', repo, fileStore);
    expect((await repo.pluginScheduledJobs.listAll()).filter(row => row.pluginId === 'acme-jobs')).toEqual([]);
  });
});

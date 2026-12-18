import { strFromU8, strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  PluginContributionDriver,
} from '../src/contribution-driver.ts';
import { PluginManager, PluginOperationError } from '../src/manager.ts';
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
  type HostCompatTable,
  type PluginBaseContext,
  type PluginManifest,
  type PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { MemoryFileStore } from '@floway-dev/test-utils';

interface FakePluginContext extends PluginBaseContext {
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
    _previousManifest: PluginManifest,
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
    let summary: ContributionActivationSummary = {
      hasDeclaredContributions: declaredKinds.length > 0,
      hasActiveContributions: false,
      hasErrors: false,
      overlayChanged: false,
      diagnostics: [],
    };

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
      summary = {
        hasDeclaredContributions: declaredKinds.length > 0,
        hasActiveContributions: valid.length > 0,
        hasErrors: diagnostics.length > 0,
        overlayChanged,
        diagnostics,
      };
      return summary;
    };

    return {
      get hasDeclaredContributions() { return summary.hasDeclaredContributions; },
      get hasActiveContributions() { return summary.hasActiveContributions; },
      get hasErrors() { return summary.hasErrors; },
      get diagnostics() { return summary.diagnostics; },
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

const makeManifest = (overrides: Partial<PluginManifest> = {}): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: 'acme-plugin',
  name: 'Acme Plugin',
  version: '1.0.0',
  hostCompat: {
    hostContractEpoch: HOST_CONTRACT_EPOCH,
  },
  contributions: {
    upstreams: [{ kind: 'acme', displayName: 'Acme' }],
  },
  server: { entry: 'server/index.mjs' },
  web: {
    entry: 'web/index.mjs',
    styles: ['web/styles.css'],
    locales: { en: 'web/locales/en.json' },
  },
  ...overrides,
});

const createInMemoryLoader = (
  handlers: Readonly<Record<string, (ctx: FakePluginContext) => void>>,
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
        handler?.(ctx as FakePluginContext);
      },
    });
  },
  ...(evictSpy !== undefined ? { evictServerModule: evictSpy } : {}),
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
      'acme-plugin': ctx => ctx.registerItem('acme'),
      'beta-plugin': ctx => ctx.registerItem('beta'),
      'healthy-plugin': ctx => ctx.registerItem('healthy'),
      'dl-plugin': ctx => ctx.registerItem('acme'),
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
    expect(driver.activeByKind.has('acme')).toBe(false);
    expect(await repo.plugins.list()).toEqual([]);
  });

  test('installOrUpdate throws loudly when server loader is uninitialized, handles idempotent create/update, web runtime without upstreams query, and gates disabled/incompatible assets', async () => {
    const bytes = packArchive(makeManifest());

    resetPluginServerLoaderForTesting();
    await expect(manager.installOrUpdate(bytes, repo, fileStore)).rejects.toThrow(/PluginServerLoader not initialized/);

    initPluginServerLoader(createInMemoryLoader({
      'acme-plugin': ctx => ctx.registerItem('acme'),
    }, evictSpy));

    const first = await manager.installOrUpdate(bytes, repo, fileStore);
    expect(first.created).toBe(true);
    expect(first.report.status).toBe('active');
    expect(driver.activeByKind.get('acme')).toBe('acme-plugin');

    // Re-uploading the same archive is idempotent and returns created: false.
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
    expect(await manager.readWebAsset('acme-plugin', first.report.sha256, 'manifest.json', repo, fileStore)).toBeNull();
    expect(await manager.readWebAsset('acme-plugin', '0'.repeat(64), 'web/index.mjs', repo, fileStore)).toBeNull();

    // Disabling must block web asset serving immediately.
    await manager.setEnabled('acme-plugin', false, repo, fileStore);
    expect(await manager.readWebAsset('acme-plugin', first.report.sha256, 'web/index.mjs', repo, fileStore)).toBeNull();
  });

  test('installOrUpdate stores Tier 2 incompatible archives without executing disallowed code, and rejects Tier 1 corrupt archives with 400', async () => {
    await expect(manager.installOrUpdate(strToU8('not-a-zip'), repo, fileStore)).rejects.toMatchObject({
      name: 'PluginOperationError',
      status: 400,
    });

    const loadSpy = vi.fn(() => Promise.resolve({ setup() {} }));
    initPluginServerLoader({ loadServerModule: loadSpy });

    const disallowedBytes = packArchive(makeManifest({ id: 'bad-import-plugin' }), {
      'server/index.mjs': `import fs from 'node:fs';\nexport default () => ({ setup() { void fs; } });`,
    });
    const tier2 = await manager.installOrUpdate(disallowedBytes, repo, fileStore);
    expect(tier2.created).toBe(true);
    expect(tier2.report.status).toBe('incompatible');
    expect(tier2.report.serverStatus).toBe('incompatible');
    expect(tier2.report.diagnostics.some(d => d.code === 'DISALLOWED_IMPORT')).toBe(true);
    expect(loadSpy).not.toHaveBeenCalled();

    const stored = await repo.plugins.getById('bad-import-plugin');
    expect(stored?.serverStatus).toBe('incompatible');
    expect(stored?.serverCompatFingerprint).toBeNull();
    expect(await manager.readWebAsset('bad-import-plugin', tier2.report.sha256, 'web/index.mjs', repo, fileStore)).toBeNull();

    // Fresh manager (cold cache) still reports Tier 2 archive as incompatible.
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
      kind: 'acme',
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
    expect((uninstallErr as PluginOperationError).status).toBe(409);
    expect((uninstallErr as PluginOperationError).inUse).toHaveLength(1);

    const dropKindV2 = packArchive(makeManifest({
      version: '2.0.0',
      contributions: { upstreams: [{ kind: 'acme-next', displayName: 'Acme Next' }] },
    }));
    await expect(manager.installOrUpdate(dropKindV2, repo, fileStore)).rejects.toMatchObject({
      status: 409,
      inUse: [{
        contributionType: 'upstream',
        contributionId: 'acme',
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
    expect(driver.activeByKind.has('acme')).toBe(false);

    const reenabled = await manager.setEnabled('acme-plugin', true, repo, fileStore);
    expect(reenabled.status).toBe('active');
    expect(driver.activeByKind.get('acme')).toBe('acme-plugin');

    await repo.upstreams.delete('up_acme');
    await manager.uninstall('acme-plugin', repo, fileStore);
    expect(driver.activeByKind.has('acme')).toBe(false);
    expect(await repo.plugins.getById('acme-plugin')).toBeNull();
    expect(evictSpy).toHaveBeenCalledWith('acme-plugin', upgraded.sha256);
  });

  test('reports incompatible epoch, missing symbol partial status, warning drift, and persisted server evaluation reconciliation', async () => {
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
    // stale or missing evaluation falls back to 'failed'.
    const manifest = makeManifest({ id: 'persisted-plugin' });
    await repo.plugins.insert({
      id: 'persisted-plugin',
      name: 'Persisted Plugin',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      archiveKey: `plugins/persisted-plugin/${'a'.repeat(64)}.flwplg`,
      manifestJson: JSON.stringify(manifest),
      enabled: true,
      serverStatus: 'active',
      serverDiagnosticsJson: null,
      serverCompatFingerprint: computeServerCompatFingerprint(manifest.hostCompat, HOST_COMPAT_TABLE),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const freshMatching = new PluginManager([new FakeContributionDriver()], { hostImport: EMPTY_HOST_IMPORT });
    expect((await freshMatching.listReports(repo))[0]?.serverStatus).toBe('active');

    await repo.plugins.updateServerEvaluation('persisted-plugin', 'a'.repeat(64), {
      serverStatus: 'active',
      serverDiagnosticsJson: null,
      serverCompatFingerprint: 'stale-fingerprint',
    });
    expect((await freshMatching.listReports(repo))[0]?.serverStatus).toBe('failed');
  });

  test('loadAllEnabled isolates broken plugins, batches driver commits into a single commitChanges call, and persists server evaluations', async () => {
    const healthyManifest = makeManifest({
      id: 'healthy-plugin',
      contributions: { upstreams: [{ kind: 'healthy', displayName: 'Healthy' }] },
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
      serverStatus: null,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const acmeManifest = makeManifest({
      id: 'acme-plugin',
      contributions: { upstreams: [{ kind: 'acme', displayName: 'Acme' }] },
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
      serverStatus: null,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const { web: _omittedWeb, ...baseCrashing } = makeManifest({
      id: 'crashing-plugin',
      contributions: { upstreams: [{ kind: 'crasher', displayName: 'Crasher' }] },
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
      serverStatus: null,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const disabledManifest = makeManifest({
      id: 'disabled-plugin',
      contributions: { upstreams: [{ kind: 'dormant', displayName: 'Dormant' }] },
    });
    await repo.plugins.insert({
      id: 'disabled-plugin',
      name: 'Disabled Plugin',
      version: '1.0.0',
      sha256: 'sha-disabled',
      archiveKey: 'plugins/disabled-plugin/sha-disabled.flwplg',
      manifestJson: JSON.stringify(disabledManifest),
      enabled: false,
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
    expect(driver.activeByKind.get('healthy')).toBe('healthy-plugin');
    expect(driver.activeByKind.get('acme')).toBe('acme-plugin');

    expect(byId.get('crashing-plugin')?.serverStatus).toBe('failed');
    expect(byId.get('crashing-plugin')?.diagnostics.some(d => d.code === 'SETUP_THROW')).toBe(true);
    expect(driver.activeByKind.has('crasher')).toBe(false);
    expect((await repo.plugins.getById('crashing-plugin'))?.serverStatus).toBe('failed');
    expect((await repo.plugins.getById('healthy-plugin'))?.serverStatus).toBe('active');

    expect(byId.get('disabled-plugin')?.status).toBe('disabled');
    expect(driver.activeByKind.has('dormant')).toBe(false);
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
      kind: 'acme',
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
      contributions: { upstreams: [{ kind: 'other-kind', displayName: 'Other' }] },
    });
    const droppedKindBytes = packArchive(droppedKindManifest);
    await expect(manager.validateArchive(droppedKindBytes, repo)).rejects.toMatchObject({ status: 409 });
  });
});

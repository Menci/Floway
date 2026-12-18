import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { z } from 'zod';

import { PluginManager, PluginOperationError } from '../src/manager.ts';
import { initPluginServerLoader, type PluginServerLoader } from '../src/server-loader.ts';
import { resetCompiledDataPlaneForTesting } from '@floway-dev/gateway-data-plane/testing';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type HostCompatTable,
  type PluginManifest,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { sha256Hex } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';
import { upstreamRegistry, type UpstreamRecord } from '@floway-dev/upstream';
import {
  createMockUpstreamRegistration,
  installMockUpstreamRegistrations,
} from '@floway-dev/upstream/testing';
import {
  createUpstreamControlPlaneRegistry,
  defineUpstreamControlPlaneRegistration,
  type AnyUpstreamControlPlaneRegistration,
  type BlueprintUpstreamRecordBase,
  type DashboardUpstreamRecordBase,
  type SerializedUpstreamRecordBase,
  type UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';
import { createMockControlPlaneRegistrations } from '@floway-dev/upstream-control-plane/testing';

const makeRegistration = (kind: string, label = kind): AnyUpstreamControlPlaneRegistration => {
  type Shape = DashboardUpstreamRecordBase & { kind: string; config: { baseUrl: string }; state: null };
  return defineUpstreamControlPlaneRegistration<Shape>()({
    kind,
    runtime: createMockUpstreamRegistration({ kind, catalogMode: 'remote' }),
    createBodyFields: { config: z.object({ baseUrl: z.string().min(1) }) },
    normalizeConfig: (record: UpstreamRecord) => record.config,
    serializeRedacted: (base: SerializedUpstreamRecordBase, record: UpstreamRecord) => ({
      ...base,
      kind,
      config: { baseUrl: String((record.config as { baseUrl?: unknown })?.baseUrl ?? label) },
      state: null,
    }),
    serializeFull: (base: SerializedUpstreamRecordBase, record: UpstreamRecord) => ({
      ...base,
      kind,
      config: { baseUrl: String((record.config as { baseUrl?: unknown })?.baseUrl ?? label) },
      state: null,
    }),
    serializeBlueprint: (base: BlueprintUpstreamRecordBase) => ({
      ...base,
      kind,
      config: { baseUrl: `https://${label}.example.com` },
      state: null,
    }),
  });
};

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
  handlers: Readonly<Record<string, (ctx: { registerUpstream: (reg: AnyUpstreamControlPlaneRegistration) => void }) => void>>,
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
        handler?.(ctx);
      },
    });
  },
});

describe('PluginManager', () => {
  let repo: InMemoryRepo;
  let fileStore: MemoryFileStore;
  let cpRegistry: UpstreamControlPlaneRegistry;
  let manager: PluginManager;

  beforeEach(() => {
    const builtins = createMockControlPlaneRegistrations();
    installMockUpstreamRegistrations(builtins.map(r => r.runtime));
    cpRegistry = createUpstreamControlPlaneRegistry(builtins);
    resetCompiledDataPlaneForTesting();
    repo = new InMemoryRepo();
    fileStore = new MemoryFileStore();
    manager = new PluginManager(cpRegistry);
    initPluginServerLoader(createInMemoryLoader({
      'acme-plugin': ctx => ctx.registerUpstream(makeRegistration('acme')),
      'healthy-plugin': ctx => ctx.registerUpstream(makeRegistration('healthy')),
    }));
  });

  afterEach(() => {
    manager.resetForTesting();
    initPluginServerLoader(null);
  });

  test('validateArchive runs dry-run preflight without mutating live registries or DB', async () => {
    const bytes = packArchive(makeManifest());
    const report = await manager.validateArchive(bytes, repo);

    expect(report.id).toBe('acme-plugin');
    expect(report.status).toBe('active');
    expect(report.serverStatus).toBe('active');
    expect(report.webStatus).toBe('compatible');
    expect(upstreamRegistry.has('acme')).toBe(false);
    expect(cpRegistry.has('acme')).toBe(false);
    expect(await repo.plugins.list()).toEqual([]);
  });

  test('install rejects 501 when unsupported, 409 on duplicate id, and activates on success', async () => {
    const bytes = packArchive(makeManifest());

    initPluginServerLoader(null);
    await expect(manager.install(bytes, repo, fileStore)).rejects.toMatchObject({
      name: 'PluginOperationError',
      status: 501,
    });

    initPluginServerLoader(createInMemoryLoader({
      'acme-plugin': ctx => ctx.registerUpstream(makeRegistration('acme')),
    }));

    const installed = await manager.install(bytes, repo, fileStore);
    expect(installed.status).toBe('active');
    expect(upstreamRegistry.has('acme')).toBe(true);
    expect(cpRegistry.has('acme')).toBe(true);

    await expect(manager.install(bytes, repo, fileStore)).rejects.toMatchObject({
      name: 'PluginOperationError',
      status: 409,
    });

    const webRuntime = await manager.getWebRuntimeResponse(repo);
    expect(webRuntime.plugins).toHaveLength(1);
    expect(webRuntime.plugins[0]!.entryUrl).toBe(`/api/plugins/acme-plugin/${installed.sha256}/assets/web/index.mjs`);
    expect(webRuntime.plugins[0]!.styleUrls).toEqual([`/api/plugins/acme-plugin/${installed.sha256}/assets/web/styles.css`]);
    expect(webRuntime.plugins[0]!.localeUrls).toEqual({
      en: `/api/plugins/acme-plugin/${installed.sha256}/assets/web/locales/en.json`,
    });

    const webEntry = await manager.readWebAsset('acme-plugin', installed.sha256, 'web/index.mjs', repo, fileStore);
    expect(webEntry?.contentType).toBe('text/javascript; charset=utf-8');
    expect(await manager.readWebAsset('acme-plugin', installed.sha256, 'server/index.mjs', repo, fileStore)).toBeNull();
    expect(await manager.readWebAsset('acme-plugin', installed.sha256, 'manifest.json', repo, fileStore)).toBeNull();
    expect(await manager.readWebAsset('acme-plugin', '0'.repeat(64), 'web/index.mjs', repo, fileStore)).toBeNull();
  });

  test('enforces inUse 409 guard on uninstall and upgrade, and allows uninstall once upstreams are removed', async () => {
    const v1 = packArchive(makeManifest({ version: '1.0.0' }));
    const installed = await manager.install(v1, repo, fileStore);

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
    await expect(manager.upgrade('acme-plugin', dropKindV2, repo, fileStore)).rejects.toMatchObject({
      status: 409,
      inUse: [{ kind: 'upstream', upstreamId: 'up_acme', upstreamName: 'Acme Primary', upstreamKind: 'acme' }],
    });

    const keepKindV2 = packArchive(makeManifest({ version: '2.0.0' }), {
      'server/index.mjs': 'export default () => ({ setup() { /* v2 */ } });',
    });
    const upgraded = await manager.upgrade('acme-plugin', keepKindV2, repo, fileStore);
    expect(upgraded.version).toBe('2.0.0');
    expect(upgraded.sha256).not.toBe(installed.sha256);
    expect(await fileStore.get(`plugins/acme-plugin/${installed.sha256}.flwplg`)).toBeNull();
    expect(await fileStore.get(`plugins/acme-plugin/${upgraded.sha256}.flwplg`)).not.toBeNull();

    const disabled = await manager.setEnabled('acme-plugin', false, repo, fileStore);
    expect(disabled.status).toBe('disabled');
    expect(upstreamRegistry.has('acme')).toBe(false);

    const reenabled = await manager.setEnabled('acme-plugin', true, repo, fileStore);
    expect(reenabled.status).toBe('active');
    expect(upstreamRegistry.has('acme')).toBe(true);

    await repo.upstreams.delete('up_acme');
    await manager.uninstall('acme-plugin', repo, fileStore);
    expect(upstreamRegistry.has('acme')).toBe(false);
    expect(await repo.plugins.getById('acme-plugin')).toBeNull();
  });

  test('reports incompatible epoch, missing symbol partial status, and warning drift using hostCompatTable', async () => {
    const customTable: HostCompatTable = {
      hostContractEpoch: 2,
      packages: {
        '@floway-dev/upstream': { upstreamRegistry: 'hash-new' },
        '@floway-dev/upstream-web': { defineUpstreamWebRegistration: 'hash-web-new' },
      },
    };
    const compatManager = new PluginManager(cpRegistry, { hostCompatTable: customTable });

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
  });

  test('loadAllEnabled isolates broken and missing plugins at boot while activating healthy siblings', async () => {
    const healthyManifest = makeManifest({
      id: 'healthy-plugin',
      contributions: { upstreams: [{ kind: 'healthy', displayName: 'Healthy' }] },
    });
    const healthyBytes = packArchive(healthyManifest);
    await fileStore.put('plugins/healthy-plugin/sha-healthy.flwplg', healthyBytes);
    await repo.plugins.upsert({
      id: 'healthy-plugin',
      name: 'Healthy Plugin',
      version: '1.0.0',
      sha256: 'sha-healthy',
      archiveKey: 'plugins/healthy-plugin/sha-healthy.flwplg',
      manifestJson: JSON.stringify(healthyManifest),
      enabled: true,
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
    await repo.plugins.upsert({
      id: 'crashing-plugin',
      name: 'Crashing Plugin',
      version: '1.0.0',
      sha256: 'sha-crash',
      archiveKey: 'plugins/crashing-plugin/sha-crash.flwplg',
      manifestJson: JSON.stringify(crashingManifest),
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const disabledManifest = makeManifest({
      id: 'disabled-plugin',
      contributions: { upstreams: [{ kind: 'dormant', displayName: 'Dormant' }] },
    });
    await repo.plugins.upsert({
      id: 'disabled-plugin',
      name: 'Disabled Plugin',
      version: '1.0.0',
      sha256: 'sha-disabled',
      archiveKey: 'plugins/disabled-plugin/sha-disabled.flwplg',
      manifestJson: JSON.stringify(disabledManifest),
      enabled: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const reports = await manager.loadAllEnabled(repo, fileStore);
    expect(reports).toHaveLength(3);

    const byId = new Map(reports.map(r => [r.id, r]));
    expect(byId.get('healthy-plugin')?.status).toBe('active');
    expect(upstreamRegistry.has('healthy')).toBe(true);

    expect(byId.get('crashing-plugin')?.serverStatus).toBe('failed');
    expect(byId.get('crashing-plugin')?.diagnostics.some(d => d.code === 'SETUP_THROW')).toBe(true);
    expect(upstreamRegistry.has('crasher')).toBe(false);

    expect(byId.get('disabled-plugin')?.status).toBe('disabled');
    expect(upstreamRegistry.has('dormant')).toBe(false);
  });

  test('bounds active server plugins via LRU eviction, prevents self-eviction, and reconciles external store mutations', async () => {
    const loadCounts = new Map<string, number>();
    const baseLoader = createInMemoryLoader({
      p1: ctx => ctx.registerUpstream(makeRegistration('kind-one', 'p1')),
      p2: ctx => ctx.registerUpstream(makeRegistration('kind-two', 'p2')),
      p3: ctx => ctx.registerUpstream(makeRegistration('kind-three', 'p3')),
    });
    initPluginServerLoader({
      maxActivePlugins: 2,
      loadServerModule: input => {
        loadCounts.set(input.pluginId, (loadCounts.get(input.pluginId) ?? 0) + 1);
        return baseLoader.loadServerModule(input);
      },
    });

    const storePlugin = async (id: string, kind: string, version = '1.0.0') => {
      const manifest = makeManifest({
        id,
        version,
        contributions: { upstreams: [{ kind, displayName: kind.toUpperCase() }] },
      });
      const bytes = packArchive(manifest);
      const sha256 = await sha256Hex(bytes);
      const archiveKey = `plugins/${id}/${sha256}.flwplg`;
      await fileStore.put(archiveKey, bytes);
      await repo.plugins.upsert({
        id,
        name: id,
        version,
        sha256,
        archiveKey,
        manifestJson: JSON.stringify(manifest),
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    };

    await storePlugin('p1', 'kind-one');
    await storePlugin('p2', 'kind-two');
    await storePlugin('p3', 'kind-three');

    const coldReports = await manager.listReports(repo);
    expect(coldReports.every(r => r.serverStatus === 'active')).toBe(true);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual([]);

    await manager.syncActivePlugins(repo, fileStore);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual([]);

    const bindings = () => ({ repo, fileStore });
    await manager.ensureKindsActive(['kind-one'], bindings);
    await manager.ensureKindsActive(['kind-two'], bindings);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual(['p1', 'p2']);

    await manager.ensureKindsActive(['kind-one'], bindings);
    expect(loadCounts.get('p1')).toBe(1);

    await manager.ensureKindsActive(['kind-three'], bindings);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual(['p1', 'p3']);
    expect(upstreamRegistry.has('kind-two')).toBe(false);
    expect(upstreamRegistry.has('kind-three')).toBe(true);

    // Requesting both an inactive plugin (p2) and the LRU active plugin (p1)
    // must promote p1 before loading p2 so p3 is evicted instead of p1.
    await manager.syncActivePlugins(repo, fileStore, { requiredKinds: ['kind-two', 'kind-one'] });
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual(['p1', 'p2']);
    expect(loadCounts.get('p1')).toBe(1);
    expect(loadCounts.get('p2')).toBe(2);

    // External sha256 upgrade in another isolate deactivates the stale version and reloads on demand.
    await storePlugin('p2', 'kind-two', '2.0.0');
    await manager.reconcileActivePlugins(repo);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual(['p1']);
    await manager.ensureKindsActive(['kind-two'], bindings);
    expect(loadCounts.get('p2')).toBe(3);

    // External disable and external delete both deactivate and drop stale state.
    await repo.plugins.setEnabled('p1', false, '2026-01-02T00:00:00.000Z');
    await repo.plugins.deleteById('p2');
    await manager.reconcileActivePlugins(repo);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual([]);
    expect(upstreamRegistry.has('kind-one')).toBe(false);
    expect(upstreamRegistry.has('kind-two')).toBe(false);

    // A transient repo failure must not poison subsequent serialized sync calls.
    const flakyRepo: Pick<Repo, 'plugins' | 'upstreams'> = {
      upstreams: repo.upstreams,
      plugins: {
        ...repo.plugins,
        list: () => Promise.reject(new Error('transient-d1-error')),
      },
    };
    await expect(manager.reconcileActivePlugins(flakyRepo)).rejects.toThrow('transient-d1-error');
    await manager.ensureKindsActive(['kind-three'], bindings);
    expect(manager.getActiveServerPluginIdsForTesting()).toEqual(['p3']);
  });

  test('readArchive returns stored archive bytes and filename, and validateArchive checks existing plugin upgrades automatically', async () => {
    const v1Manifest = makeManifest({ id: 'dl-plugin', version: '1.2.3' });
    const v1Bytes = packArchive(v1Manifest);
    await manager.install(v1Bytes, repo, fileStore);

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

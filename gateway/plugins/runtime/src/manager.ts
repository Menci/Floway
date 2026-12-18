import {
  unpackAndAuditPluginArchive,
  unpackPluginArchiveEntries,
  type UnpackedPluginArchive,
} from './archive.ts';
import { createServerHostImport } from './host-modules.ts';
import { getPluginServerLoader } from './server-loader.ts';
import type {
  CollectedPluginContributions,
  ExtensionPointDriver,
  ServerPluginContext,
} from './types.ts';
import { UpstreamExtensionPointDriver } from './upstream-driver.ts';
import {
  computePluginOverallStatus,
  evaluateHostCompatSide,
  HOST_COMPAT_TABLE,
  isValidPluginArchivePath,
  parsePluginManifest,
  PLUGIN_ARCHIVE_EXTENSION,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type HostCompatTable,
  type HostImportFn,
  type PluginBrokenContribution,
  type PluginDiagnosticItem,
  type PluginManifest,
  type PluginOverallStatus,
  type PluginRuntimeReport,
  type PluginServerStatus,
  type PluginUsageRef,
  type PluginWebRuntimeEntry,
  type PluginWebRuntimeResponse,
  type PluginWebStatus,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo, StoredPluginRecord } from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';
import { upstreamRegistry } from '@floway-dev/upstream';
import type {
  AnyUpstreamControlPlaneRegistration,
  UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export type PluginOperationErrorStatus = 400 | 404 | 409 | 501;

export class PluginOperationError extends Error {
  readonly status: PluginOperationErrorStatus;
  readonly inUse?: readonly PluginUsageRef[];
  readonly diagnostics?: readonly PluginDiagnosticItem[];

  constructor(
    status: PluginOperationErrorStatus,
    message: string,
    options?: {
      readonly inUse?: readonly PluginUsageRef[];
      readonly diagnostics?: readonly PluginDiagnosticItem[];
    },
  ) {
    super(message);
    this.name = 'PluginOperationError';
    this.status = status;
    if (options?.inUse !== undefined) this.inUse = options.inUse;
    if (options?.diagnostics !== undefined) this.diagnostics = options.diagnostics;
  }
}

export interface PluginManagerOptions {
  readonly hostCompatTable?: HostCompatTable;
  readonly hostImport?: HostImportFn;
  readonly extraDrivers?: readonly ExtensionPointDriver[];
}

export interface PluginWebAsset {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const contentTypeForAssetPath = (assetPath: string): string => {
  const lower = assetPath.toLowerCase();
  if (lower.endsWith('.mjs') || lower.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  return 'application/octet-stream';
};

const archiveKeyFor = (pluginId: string, sha256: string): string =>
  `plugins/${pluginId}/${sha256}${PLUGIN_ARCHIVE_EXTENSION}`;

const webAssetUrl = (pluginId: string, sha256: string, assetPath: string): string =>
  `/api/plugins/${pluginId}/${sha256}/assets/${assetPath}`;

const declaredWebAssetPaths = (manifest: PluginManifest): ReadonlySet<string> => {
  if (manifest.web === undefined) return new Set();
  const paths = new Set<string>([manifest.web.entry]);
  for (const stylePath of manifest.web.styles ?? []) paths.add(stylePath);
  for (const localePath of Object.values(manifest.web.locales ?? {})) paths.add(localePath);
  if (manifest.server !== undefined) {
    paths.delete(manifest.server.entry);
  }
  return paths;
};

const computeOverridesBuiltins = (manifest: PluginManifest | null): readonly string[] => {
  if (manifest === null) return [];
  return (manifest.contributions.upstreams ?? [])
    .map(entry => entry.kind)
    .filter(kind => upstreamRegistry.isBuiltin(kind));
};

const parseStoredManifest = (
  manifestJson: string,
): { readonly manifest: PluginManifest; readonly diagnostics: readonly PluginDiagnosticItem[] } | {
  readonly manifest: null;
  readonly diagnostics: readonly PluginDiagnosticItem[];
} => {
  let raw: unknown;
  try {
    raw = JSON.parse(manifestJson);
  } catch (error) {
    return {
      manifest: null,
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_SCHEMA',
        message: `Stored plugin manifest_json is corrupt: ${errorMessage(error)}`,
      }],
    };
  }

  if (
    typeof raw === 'object'
    && raw !== null
    && !Array.isArray(raw)
    && 'schemaVersion' in raw
    && (raw as { schemaVersion?: unknown }).schemaVersion !== PLUGIN_MANIFEST_SCHEMA_VERSION
  ) {
    const versionLabel = JSON.stringify((raw as { schemaVersion?: unknown }).schemaVersion);
    return {
      manifest: null,
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_SCHEMA',
        message: `Stored plugin targets manifest schemaVersion ${versionLabel}, but host requires schemaVersion ${PLUGIN_MANIFEST_SCHEMA_VERSION}.`,
      }],
    };
  }

  try {
    return { manifest: parsePluginManifest(raw), diagnostics: [] };
  } catch (error) {
    return {
      manifest: null,
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_SCHEMA',
        message: `Stored plugin manifest is incompatible with host schema: ${errorMessage(error)}`,
      }],
    };
  }
};

const evaluateWebStatus = (
  enabled: boolean,
  manifest: PluginManifest,
  hostCompatTable: HostCompatTable,
): { readonly status: PluginWebStatus; readonly diagnostics: readonly PluginDiagnosticItem[] } => {
  if (manifest.web === undefined) {
    return { status: 'not-provided', diagnostics: [] };
  }
  const diagnostics = evaluateHostCompatSide('web', manifest.hostCompat, hostCompatTable);
  if (!enabled) {
    return { status: 'disabled', diagnostics };
  }
  if (diagnostics.some(item => item.severity === 'error')) {
    return { status: 'incompatible', diagnostics };
  }
  if (diagnostics.some(item => item.severity === 'warning')) {
    return { status: 'warning', diagnostics };
  }
  return { status: 'compatible', diagnostics };
};

const deriveOverallStatus = (
  enabled: boolean,
  serverStatus: PluginServerStatus,
  webStatus: PluginWebStatus,
  brokenContributions: readonly PluginBrokenContribution[],
): PluginOverallStatus => {
  const base = computePluginOverallStatus(enabled, serverStatus, webStatus);
  if (base === 'active' && brokenContributions.length > 0) return 'partial';
  return base;
};

export class PluginManager {
  private readonly drivers: readonly ExtensionPointDriver[];
  private readonly hostCompatTable: HostCompatTable;
  private readonly hostImport: HostImportFn;
  private readonly reports = new Map<string, PluginRuntimeReport>();
  private readonly webAssetCache = new Map<string, ReadonlyMap<string, Uint8Array>>();

  constructor(
    controlPlaneRegistry: UpstreamControlPlaneRegistry,
    options: PluginManagerOptions = {},
  ) {
    this.drivers = [
      new UpstreamExtensionPointDriver(controlPlaneRegistry),
      ...(options.extraDrivers ?? []),
    ];
    this.hostCompatTable = options.hostCompatTable ?? HOST_COMPAT_TABLE;
    this.hostImport = options.hostImport ?? createServerHostImport();
  }

  async loadAllEnabled(
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<readonly PluginRuntimeReport[]> {
    const records = await repo.plugins.list();
    const results: PluginRuntimeReport[] = [];

    for (const record of records) {
      try {
        const report = record.enabled
          ? await this.activateStoredRecord(record, repo, fileStore)
          : await this.buildDisabledReport(record, repo);
        this.reports.set(record.id, report);
        results.push(report);
      } catch (error) {
        // Boot isolation: one malformed or throwing plugin must never prevent
        // the gateway or sibling plugins from starting.
        this.deactivateOnDrivers(record.id);
        const fallback = this.buildCrashFallbackReport(record, error);
        this.reports.set(record.id, fallback);
        results.push(fallback);
      }
    }

    return results;
  }

  async validateArchive(
    bytes: Uint8Array,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    options?: { readonly existingPluginId?: string },
  ): Promise<PluginRuntimeReport> {
    const now = new Date().toISOString();
    const unpacked = await unpackAndAuditPluginArchive(bytes);
    if (!unpacked.ok) {
      if (unpacked.diagnostics.length > 0) {
        const manifest = unpacked.manifest ?? null;
        const hasServerError = unpacked.diagnostics.some(d => d.side === 'server' && d.severity === 'error');
        const hasWebError = unpacked.diagnostics.some(d => d.side === 'web' && d.severity === 'error');
        const serverStatus: PluginServerStatus = manifest === null
          ? 'incompatible'
          : (manifest.server === undefined ? 'not-provided' : (hasServerError ? 'incompatible' : 'active'));
        const webStatus: PluginWebStatus = manifest === null
          ? 'not-provided'
          : (manifest.web === undefined ? 'not-provided' : (hasWebError ? 'incompatible' : 'compatible'));
        return {
          id: manifest?.id ?? unpacked.rawIdentity?.id ?? '',
          name: manifest?.name ?? unpacked.rawIdentity?.name ?? '',
          version: manifest?.version ?? unpacked.rawIdentity?.version ?? '',
          sha256: unpacked.sha256 ?? '',
          enabled: true,
          createdAt: now,
          updatedAt: now,
          manifest,
          serverStatus,
          webStatus,
          status: 'incompatible',
          overridesBuiltins: computeOverridesBuiltins(manifest),
          inUse: manifest !== null ? await this.inspectUsage(manifest, repo) : [],
          brokenContributions: [],
          diagnostics: unpacked.diagnostics,
        };
      }
      throw new PluginOperationError(400, unpacked.error, { diagnostics: unpacked.diagnostics });
    }

    const { archive } = unpacked;
    const { manifest } = archive;
    const diagnostics: PluginDiagnosticItem[] = [];

    let inUse: readonly PluginUsageRef[] = await this.inspectUsage(manifest, repo);
    if (options?.existingPluginId !== undefined) {
      if (manifest.id !== options.existingPluginId) {
        throw new PluginOperationError(
          409,
          `Archive plugin id "${manifest.id}" does not match target plugin "${options.existingPluginId}".`,
        );
      }
      const existing = await repo.plugins.getById(options.existingPluginId);
      if (existing !== null) {
        const parsedOld = parseStoredManifest(existing.manifestJson);
        if (parsedOld.manifest !== null) {
          const oldUsage = await this.inspectUsage(parsedOld.manifest, repo);
          inUse = oldUsage;
          for (const driver of this.drivers) {
            const check = driver.validateUpgrade(parsedOld.manifest, manifest, oldUsage);
            if (!check.ok) {
              throw new PluginOperationError(409, check.error, { inUse: check.inUse });
            }
          }
        }
      }
    }

    const report = await this.evaluateArchive(
      {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        sha256: archive.sha256,
        archiveKey: archiveKeyFor(manifest.id, archive.sha256),
        manifestJson: JSON.stringify(manifest),
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
      archive,
      inUse,
      { dryRun: true, extraDiagnostics: diagnostics },
    );

    return report;
  }

  async install(
    bytes: Uint8Array,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<PluginRuntimeReport> {
    if (getPluginServerLoader() === null) {
      throw new PluginOperationError(501, 'Plugins are not supported on this runtime.');
    }

    const unpacked = await unpackAndAuditPluginArchive(bytes);
    if (!unpacked.ok) {
      throw new PluginOperationError(400, unpacked.error, { diagnostics: unpacked.diagnostics });
    }

    const { archive } = unpacked;
    const { manifest, sha256 } = archive;

    const existing = await repo.plugins.getById(manifest.id);
    if (existing !== null) {
      throw new PluginOperationError(409, `Plugin "${manifest.id}" is already installed.`);
    }

    const now = new Date().toISOString();
    const archiveKey = archiveKeyFor(manifest.id, sha256);
    const record: StoredPluginRecord = {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      sha256,
      archiveKey,
      manifestJson: JSON.stringify(manifest),
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };

    await fileStore.put(archiveKey, bytes);
    await repo.plugins.upsert(record);

    this.cacheWebAssets(record.id, record.sha256, archive);
    const inUse = await this.inspectUsage(manifest, repo);
    const report = await this.evaluateArchive(record, archive, inUse, { dryRun: false });
    this.reports.set(record.id, report);
    return report;
  }

  async upgrade(
    pluginId: string,
    bytes: Uint8Array,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<PluginRuntimeReport> {
    if (getPluginServerLoader() === null) {
      throw new PluginOperationError(501, 'Plugins are not supported on this runtime.');
    }

    const existing = await repo.plugins.getById(pluginId);
    if (existing === null) {
      throw new PluginOperationError(404, `Plugin "${pluginId}" not found.`);
    }

    const unpacked = await unpackAndAuditPluginArchive(bytes);
    if (!unpacked.ok) {
      throw new PluginOperationError(400, unpacked.error, { diagnostics: unpacked.diagnostics });
    }

    const { archive } = unpacked;
    const { manifest, sha256 } = archive;

    if (manifest.id !== pluginId) {
      throw new PluginOperationError(
        409,
        `Archive plugin id "${manifest.id}" does not match target plugin "${pluginId}".`,
      );
    }

    const parsedOld = parseStoredManifest(existing.manifestJson);
    if (parsedOld.manifest !== null) {
      const oldUsage = await this.inspectUsage(parsedOld.manifest, repo);
      for (const driver of this.drivers) {
        const check = driver.validateUpgrade(parsedOld.manifest, manifest, oldUsage);
        if (!check.ok) {
          throw new PluginOperationError(409, check.error, { inUse: check.inUse });
        }
      }
    }

    const now = new Date().toISOString();
    const archiveKey = archiveKeyFor(manifest.id, sha256);
    const nextRecord: StoredPluginRecord = {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      sha256,
      archiveKey,
      manifestJson: JSON.stringify(manifest),
      enabled: existing.enabled,
      createdAt: existing.createdAt,
      updatedAt: now,
    };

    await fileStore.put(archiveKey, bytes);
    await repo.plugins.upsert(nextRecord);

    if (existing.sha256 !== sha256) {
      this.webAssetCache.delete(this.cacheKey(existing.id, existing.sha256));
    }
    this.cacheWebAssets(nextRecord.id, nextRecord.sha256, archive);

    const inUse = await this.inspectUsage(manifest, repo);
    const report = nextRecord.enabled
      ? await this.evaluateArchive(nextRecord, archive, inUse, { dryRun: false })
      : await this.buildDisabledReport(nextRecord, repo);
    this.reports.set(nextRecord.id, report);

    if (existing.archiveKey !== archiveKey) {
      await fileStore.deleteKeys([existing.archiveKey]);
    }

    return report;
  }

  async setEnabled(
    pluginId: string,
    enabled: boolean,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<PluginRuntimeReport> {
    const existing = await repo.plugins.getById(pluginId);
    if (existing === null) {
      throw new PluginOperationError(404, `Plugin "${pluginId}" not found.`);
    }
    if (enabled && getPluginServerLoader() === null) {
      throw new PluginOperationError(501, 'Plugins are not supported on this runtime.');
    }

    const now = new Date().toISOString();
    await repo.plugins.setEnabled(pluginId, enabled, now);
    const updated: StoredPluginRecord = { ...existing, enabled, updatedAt: now };

    if (!enabled) {
      this.deactivateOnDrivers(pluginId);
      const report = await this.buildDisabledReport(updated, repo);
      this.reports.set(pluginId, report);
      return report;
    }

    const report = await this.activateStoredRecord(updated, repo, fileStore);
    this.reports.set(pluginId, report);
    return report;
  }

  async uninstall(
    pluginId: string,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<void> {
    const existing = await repo.plugins.getById(pluginId);
    if (existing === null) {
      throw new PluginOperationError(404, `Plugin "${pluginId}" not found.`);
    }

    const parsed = parseStoredManifest(existing.manifestJson);
    if (parsed.manifest !== null) {
      const inUse = await this.inspectUsage(parsed.manifest, repo);
      if (inUse.length > 0) {
        throw new PluginOperationError(
          409,
          `Plugin "${pluginId}" cannot be uninstalled while in use by ${inUse.length} upstream(s).`,
          { inUse },
        );
      }
    }

    this.deactivateOnDrivers(pluginId);
    this.reports.delete(pluginId);
    this.webAssetCache.delete(this.cacheKey(existing.id, existing.sha256));

    await repo.plugins.deleteById(pluginId);
    await fileStore.deleteKeys([existing.archiveKey]);
  }

  async listReports(repo: Pick<Repo, 'plugins' | 'upstreams'>): Promise<PluginRuntimeReport[]> {
    const records = await repo.plugins.list();
    const currentIds = new Set(records.map(record => record.id));
    for (const cachedId of [...this.reports.keys()]) {
      if (!currentIds.has(cachedId)) this.reports.delete(cachedId);
    }

    const reports: PluginRuntimeReport[] = [];
    for (const record of records) {
      const cached = this.reports.get(record.id);
      if (cached !== undefined && cached.sha256 === record.sha256 && cached.enabled === record.enabled) {
        const inUse = cached.manifest !== null ? await this.inspectUsage(cached.manifest, repo) : [];
        reports.push({
          ...cached,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          inUse,
        });
        continue;
      }

      const synthesized = record.enabled
        ? await this.buildBaselineStoredReport(record, repo)
        : await this.buildDisabledReport(record, repo);
      reports.push(synthesized);
    }
    return reports;
  }

  async getWebRuntimeResponse(repo: Pick<Repo, 'plugins' | 'upstreams'>): Promise<PluginWebRuntimeResponse> {
    const reports = await this.listReports(repo);
    const plugins: PluginWebRuntimeEntry[] = [];

    for (const report of reports) {
      if (!report.enabled) continue;
      const manifest = report.manifest;
      if (manifest === null) {
        plugins.push({
          id: report.id,
          name: report.name,
          version: report.version,
          sha256: report.sha256,
          status: 'incompatible',
          contributions: {},
          entryUrl: null,
          styleUrls: [],
          localeUrls: {},
          diagnostics: report.diagnostics,
        });
        continue;
      }

      const webDiagnostics = report.diagnostics.filter(item => item.side === 'web');
      const webLoadable = manifest.web !== undefined
        && (report.webStatus === 'compatible' || report.webStatus === 'warning');

      plugins.push({
        id: report.id,
        name: report.name,
        version: report.version,
        sha256: report.sha256,
        status: report.webStatus,
        contributions: manifest.contributions,
        entryUrl: webLoadable ? webAssetUrl(report.id, report.sha256, manifest.web!.entry) : null,
        styleUrls: webLoadable
          ? (manifest.web!.styles ?? []).map(stylePath => webAssetUrl(report.id, report.sha256, stylePath))
          : [],
        localeUrls: webLoadable
          ? Object.fromEntries(
              Object.entries(manifest.web!.locales ?? {}).map(([locale, localePath]) => [
                locale,
                webAssetUrl(report.id, report.sha256, localePath),
              ]),
            )
          : {},
        diagnostics: webDiagnostics,
      });
    }

    return { plugins };
  }

  async readWebAsset(
    pluginId: string,
    sha256: string,
    assetPath: string,
    repo: Pick<Repo, 'plugins'>,
    fileStore: FileStore,
  ): Promise<PluginWebAsset | null> {
    if (!isValidPluginArchivePath(assetPath)) return null;

    const record = await repo.plugins.getById(pluginId);
    if (record === null || record.sha256 !== sha256) return null;

    const parsed = parseStoredManifest(record.manifestJson);
    if (parsed.manifest === null) return null;

    const allowedPaths = declaredWebAssetPaths(parsed.manifest);
    if (!allowedPaths.has(assetPath)) return null;

    const key = this.cacheKey(pluginId, sha256);
    let cachedAssets = this.webAssetCache.get(key);
    if (cachedAssets === undefined) {
      const archiveBytes = await fileStore.get(record.archiveKey);
      if (archiveBytes === null) return null;
      const unpacked = unpackPluginArchiveEntries(archiveBytes);
      if (!unpacked.ok) return null;
      const filtered = new Map<string, Uint8Array>();
      for (const path of allowedPaths) {
        const entry = unpacked.entries.get(path);
        if (entry !== undefined) filtered.set(path, entry);
      }
      cachedAssets = filtered;
      this.webAssetCache.set(key, cachedAssets);
    }

    const bytes = cachedAssets.get(assetPath);
    if (bytes === undefined) return null;

    return {
      bytes,
      contentType: contentTypeForAssetPath(assetPath),
    };
  }

  resetForTesting(): void {
    const activeIds = new Set(this.reports.keys());
    this.reports.clear();
    this.webAssetCache.clear();
    for (const pluginId of activeIds) {
      this.deactivateOnDrivers(pluginId);
    }
  }

  private cacheKey(pluginId: string, sha256: string): string {
    return `${pluginId}:${sha256}`;
  }

  private cacheWebAssets(pluginId: string, sha256: string, archive: UnpackedPluginArchive): void {
    const allowed = declaredWebAssetPaths(archive.manifest);
    if (allowed.size === 0) return;
    const assets = new Map<string, Uint8Array>();
    for (const path of allowed) {
      const entry = archive.entries.get(path);
      if (entry !== undefined) assets.set(path, entry);
    }
    this.webAssetCache.set(this.cacheKey(pluginId, sha256), assets);
  }

  private deactivateOnDrivers(pluginId: string): void {
    for (const driver of this.drivers) {
      driver.deactivatePlugin(pluginId);
    }
  }

  private async inspectUsage(
    manifest: PluginManifest,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<readonly PluginUsageRef[]> {
    const usage: PluginUsageRef[] = [];
    for (const driver of this.drivers) {
      usage.push(...await driver.inspectUsage(manifest, repo));
    }
    return usage;
  }

  private async activateStoredRecord(
    record: StoredPluginRecord,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<PluginRuntimeReport> {
    const archiveBytes = await fileStore.get(record.archiveKey);
    const parsedStored = parseStoredManifest(record.manifestJson);
    const storedManifest = parsedStored.manifest;
    const inUse = storedManifest !== null ? await this.inspectUsage(storedManifest, repo) : [];

    if (archiveBytes === null) {
      this.deactivateOnDrivers(record.id);
      const diagnostic: PluginDiagnosticItem = {
        side: 'server',
        severity: 'error',
        code: 'LOAD_THROW',
        message: `Plugin archive "${record.archiveKey}" is missing from file store.`,
        detail: record.archiveKey,
      };
      const serverStatus: PluginServerStatus = storedManifest?.server === undefined && storedManifest !== null
        ? 'not-provided'
        : 'failed';
      const webStatus: PluginWebStatus = storedManifest?.web === undefined
        ? 'not-provided'
        : 'incompatible';
      return {
        id: record.id,
        name: record.name,
        version: record.version,
        sha256: record.sha256,
        enabled: true,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        manifest: storedManifest,
        serverStatus,
        webStatus,
        status: deriveOverallStatus(true, serverStatus, webStatus, []),
        overridesBuiltins: computeOverridesBuiltins(storedManifest),
        inUse,
        brokenContributions: [],
        diagnostics: [...parsedStored.diagnostics, diagnostic],
      };
    }

    const unpacked = await unpackAndAuditPluginArchive(archiveBytes);
    if (!unpacked.ok) {
      this.deactivateOnDrivers(record.id);
      const manifest = unpacked.manifest ?? storedManifest;
      const diagnostics: PluginDiagnosticItem[] = unpacked.diagnostics.length > 0
        ? [...unpacked.diagnostics]
        : [{
            side: 'server',
            severity: 'error',
            code: 'LOAD_THROW',
            message: unpacked.error,
          }];
      const serverStatus: PluginServerStatus = manifest?.server === undefined && manifest !== null
        ? 'not-provided'
        : 'incompatible';
      const webStatus: PluginWebStatus = manifest?.web === undefined
        ? 'not-provided'
        : 'incompatible';
      return {
        id: record.id,
        name: record.name,
        version: record.version,
        sha256: record.sha256,
        enabled: true,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        manifest,
        serverStatus,
        webStatus,
        status: 'incompatible',
        overridesBuiltins: computeOverridesBuiltins(manifest),
        inUse,
        brokenContributions: [],
        diagnostics,
      };
    }

    this.cacheWebAssets(record.id, record.sha256, unpacked.archive);
    return await this.evaluateArchive(record, unpacked.archive, inUse, { dryRun: false });
  }

  private async evaluateArchive(
    record: StoredPluginRecord,
    archive: UnpackedPluginArchive,
    inUse: readonly PluginUsageRef[],
    options: {
      readonly dryRun: boolean;
      readonly extraDiagnostics?: readonly PluginDiagnosticItem[];
    },
  ): Promise<PluginRuntimeReport> {
    const { manifest } = archive;
    const diagnostics: PluginDiagnosticItem[] = [...(options.extraDiagnostics ?? [])];
    const brokenContributions: PluginBrokenContribution[] = [];

    const webEval = evaluateWebStatus(record.enabled, manifest, this.hostCompatTable);
    diagnostics.push(...webEval.diagnostics);

    let serverStatus: PluginServerStatus;
    if (manifest.server === undefined) {
      serverStatus = 'not-provided';
      if (!options.dryRun) {
        this.deactivateOnDrivers(record.id);
      }
    } else if (!record.enabled) {
      serverStatus = 'disabled';
      diagnostics.push(...evaluateHostCompatSide('server', manifest.hostCompat, this.hostCompatTable));
      if (!options.dryRun) {
        this.deactivateOnDrivers(record.id);
      }
    } else {
      const serverCompatDiags = evaluateHostCompatSide('server', manifest.hostCompat, this.hostCompatTable);
      diagnostics.push(...serverCompatDiags);

      if (serverCompatDiags.some(item => item.severity === 'error')) {
        serverStatus = 'incompatible';
        if (!options.dryRun) {
          this.deactivateOnDrivers(record.id);
        }
      } else {
        const loader = getPluginServerLoader();
        if (loader === null) {
          serverStatus = 'failed';
          diagnostics.push({
            side: 'server',
            severity: 'error',
            code: 'LOAD_THROW',
            message: 'Plugin server runtime is not supported on this platform.',
          });
          if (!options.dryRun) {
            this.deactivateOnDrivers(record.id);
          }
        } else {
          const entryBytes = archive.entries.get(manifest.server.entry)!;
          let source: string;
          try {
            source = utf8Decoder.decode(entryBytes);
          } catch (error) {
            serverStatus = 'failed';
            diagnostics.push({
              side: 'server',
              severity: 'error',
              code: 'LOAD_THROW',
              message: `Failed to decode server entry "${manifest.server.entry}": ${errorMessage(error)}`,
              detail: errorMessage(error),
            });
            if (!options.dryRun) {
              this.deactivateOnDrivers(record.id);
            }
            return {
              id: record.id,
              name: record.name,
              version: record.version,
              sha256: record.sha256,
              enabled: record.enabled,
              createdAt: record.createdAt,
              updatedAt: record.updatedAt,
              manifest,
              serverStatus,
              webStatus: webEval.status,
              status: deriveOverallStatus(record.enabled, serverStatus, webEval.status, brokenContributions),
              overridesBuiltins: computeOverridesBuiltins(manifest),
              inUse,
              brokenContributions,
              diagnostics,
            };
          }

          let loadedModule;
          try {
            loadedModule = await loader.loadServerModule({
              pluginId: record.id,
              sha256: archive.sha256,
              entryPath: manifest.server.entry,
              source,
              hostImport: this.hostImport,
            });
          } catch (error) {
            serverStatus = 'failed';
            diagnostics.push({
              side: 'server',
              severity: 'error',
              code: 'LOAD_THROW',
              message: `Failed to load plugin server module: ${errorMessage(error)}`,
              detail: errorMessage(error),
            });
            if (!options.dryRun) {
              this.deactivateOnDrivers(record.id);
            }
            return {
              id: record.id,
              name: record.name,
              version: record.version,
              sha256: record.sha256,
              enabled: record.enabled,
              createdAt: record.createdAt,
              updatedAt: record.updatedAt,
              manifest,
              serverStatus,
              webStatus: webEval.status,
              status: deriveOverallStatus(record.enabled, serverStatus, webEval.status, brokenContributions),
              overridesBuiltins: computeOverridesBuiltins(manifest),
              inUse,
              brokenContributions,
              diagnostics,
            };
          }

          const collectedUpstreams: AnyUpstreamControlPlaneRegistration[] = [];
          const ctx: ServerPluginContext = {
            pluginId: record.id,
            registerUpstream: registration => {
              collectedUpstreams.push(registration);
            },
          };

          try {
            await loadedModule.setup(ctx);
          } catch (error) {
            serverStatus = 'failed';
            diagnostics.push({
              side: 'server',
              severity: 'error',
              code: 'SETUP_THROW',
              message: `Plugin setup() threw an error: ${errorMessage(error)}`,
              detail: errorMessage(error),
            });
            if (!options.dryRun) {
              this.deactivateOnDrivers(record.id);
            }
            return {
              id: record.id,
              name: record.name,
              version: record.version,
              sha256: record.sha256,
              enabled: record.enabled,
              createdAt: record.createdAt,
              updatedAt: record.updatedAt,
              manifest,
              serverStatus,
              webStatus: webEval.status,
              status: deriveOverallStatus(record.enabled, serverStatus, webEval.status, brokenContributions),
              overridesBuiltins: computeOverridesBuiltins(manifest),
              inUse,
              brokenContributions,
              diagnostics,
            };
          }

          const contributions: CollectedPluginContributions = { upstreams: collectedUpstreams };
          let totalDeclared = 0;
          let totalActive = 0;

          for (const driver of this.drivers) {
            const activation = driver.activatePlugin({
              pluginId: record.id,
              manifest,
              contributions,
              dryRun: options.dryRun,
            });
            totalDeclared += activation.declaredCount;
            totalActive += activation.activeCount;
            brokenContributions.push(...activation.brokenContributions);
            diagnostics.push(...activation.diagnostics);
          }

          if (totalDeclared > 0 && totalActive === 0) {
            serverStatus = 'failed';
          } else {
            serverStatus = 'active';
          }
        }
      }
    }

    return {
      id: record.id,
      name: record.name,
      version: record.version,
      sha256: record.sha256,
      enabled: record.enabled,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      manifest,
      serverStatus,
      webStatus: webEval.status,
      status: deriveOverallStatus(record.enabled, serverStatus, webEval.status, brokenContributions),
      overridesBuiltins: computeOverridesBuiltins(manifest),
      inUse,
      brokenContributions,
      diagnostics,
    };
  }

  private async buildDisabledReport(
    record: StoredPluginRecord,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<PluginRuntimeReport> {
    const parsed = parseStoredManifest(record.manifestJson);
    const manifest = parsed.manifest;
    const diagnostics: PluginDiagnosticItem[] = [...parsed.diagnostics];
    if (manifest !== null) {
      if (manifest.server !== undefined) {
        diagnostics.push(...evaluateHostCompatSide('server', manifest.hostCompat, this.hostCompatTable));
      }
      if (manifest.web !== undefined) {
        diagnostics.push(...evaluateHostCompatSide('web', manifest.hostCompat, this.hostCompatTable));
      }
    }
    const serverStatus: PluginServerStatus = manifest === null
      ? 'disabled'
      : (manifest.server !== undefined ? 'disabled' : 'not-provided');
    const webStatus: PluginWebStatus = manifest === null
      ? 'not-provided'
      : (manifest.web !== undefined ? 'disabled' : 'not-provided');
    const inUse = manifest !== null ? await this.inspectUsage(manifest, repo) : [];

    return {
      id: record.id,
      name: record.name,
      version: record.version,
      sha256: record.sha256,
      enabled: false,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      manifest,
      serverStatus,
      webStatus,
      status: 'disabled',
      overridesBuiltins: computeOverridesBuiltins(manifest),
      inUse,
      brokenContributions: [],
      diagnostics,
    };
  }

  private async buildBaselineStoredReport(
    record: StoredPluginRecord,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<PluginRuntimeReport> {
    const parsed = parseStoredManifest(record.manifestJson);
    const manifest = parsed.manifest;
    if (manifest === null) {
      return {
        id: record.id,
        name: record.name,
        version: record.version,
        sha256: record.sha256,
        enabled: record.enabled,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        manifest: null,
        serverStatus: 'incompatible',
        webStatus: 'not-provided',
        status: 'incompatible',
        overridesBuiltins: [],
        inUse: [],
        brokenContributions: [],
        diagnostics: parsed.diagnostics,
      };
    }

    const diagnostics: PluginDiagnosticItem[] = [];
    const webEval = evaluateWebStatus(true, manifest, this.hostCompatTable);
    diagnostics.push(...webEval.diagnostics);

    let serverStatus: PluginServerStatus;
    if (manifest.server === undefined) {
      serverStatus = 'not-provided';
    } else {
      const serverDiags = evaluateHostCompatSide('server', manifest.hostCompat, this.hostCompatTable);
      diagnostics.push(...serverDiags);
      if (serverDiags.some(item => item.severity === 'error')) {
        serverStatus = 'incompatible';
      } else {
        serverStatus = 'failed';
      }
    }

    return {
      id: record.id,
      name: record.name,
      version: record.version,
      sha256: record.sha256,
      enabled: record.enabled,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      manifest,
      serverStatus,
      webStatus: webEval.status,
      status: deriveOverallStatus(true, serverStatus, webEval.status, []),
      overridesBuiltins: computeOverridesBuiltins(manifest),
      inUse: await this.inspectUsage(manifest, repo),
      brokenContributions: [],
      diagnostics,
    };
  }

  private buildCrashFallbackReport(record: StoredPluginRecord, error: unknown): PluginRuntimeReport {
    const parsed = parseStoredManifest(record.manifestJson);
    const manifest = parsed.manifest;
    const serverStatus: PluginServerStatus = manifest?.server === undefined && manifest !== null
      ? 'not-provided'
      : 'failed';
    const webStatus: PluginWebStatus = manifest?.web === undefined
      ? 'not-provided'
      : 'incompatible';
    return {
      id: record.id,
      name: record.name,
      version: record.version,
      sha256: record.sha256,
      enabled: record.enabled,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      manifest,
      serverStatus,
      webStatus,
      status: 'incompatible',
      overridesBuiltins: computeOverridesBuiltins(manifest),
      inUse: [],
      brokenContributions: [],
      diagnostics: [
        ...parsed.diagnostics,
        {
          side: 'server',
          severity: 'error',
          code: 'LOAD_THROW',
          message: `Unexpected error while loading plugin "${record.id}": ${errorMessage(error)}`,
          detail: errorMessage(error),
        },
      ],
    };
  }
}

let currentPluginManager: PluginManager | null = null;

export const initPluginManager = (manager: PluginManager | null): void => {
  currentPluginManager = manager;
};

export const getPluginManager = (): PluginManager => {
  if (currentPluginManager === null) {
    throw new Error('PluginManager not initialized — call initPluginManager() first');
  }
  return currentPluginManager;
};

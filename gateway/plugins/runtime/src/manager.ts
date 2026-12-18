import {
  unpackAndAuditPluginArchive,
  unpackPluginArchiveEntries,
  type UnpackedPluginArchive,
} from './archive.ts';
import { HOST_SERVER_IMPORT } from './host-modules.ts';
import { getPluginServerLoader, type ServerPluginContext } from './server-loader.ts';
import { computeOverridesBuiltins, UpstreamPluginDriver } from './upstream-driver.ts';
import {
  collectDeclaredWebAssetPaths,
  computePluginOverallStatus,
  evaluateHostCompatSide,
  HOST_COMPAT_TABLE,
  isValidPluginArchivePath,
  PLUGIN_ARCHIVE_EXTENSION,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  pluginManifestSchema,
  readUnsupportedManifestSchemaVersion,
  type HostCompatTable,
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
import type {
  AnyUpstreamControlPlaneRegistration,
  UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';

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
}

export interface PluginWebAsset {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface PluginArchiveDownload {
  readonly bytes: Uint8Array;
  readonly filename: string;
}

interface ReportMetadata {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface ServerEvaluationResult {
  readonly serverStatus: PluginServerStatus;
  readonly brokenContributions: readonly PluginBrokenContribution[];
  readonly diagnostics: readonly PluginDiagnosticItem[];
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

export const buildPluginWebAssetUrl = (pluginId: string, sha256: string, assetPath: string): string =>
  `/api/plugins/${pluginId}/${sha256}/assets/${assetPath}`;

export const parsePluginWebAssetPath = (
  fullPath: string,
  pluginId: string,
  sha256: string,
): string | null => {
  const prefix = buildPluginWebAssetUrl(pluginId, sha256, '');
  if (!fullPath.startsWith(prefix)) return null;
  const raw = fullPath.slice(prefix.length);
  if (raw.length === 0) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

const declaredWebAssetPaths = (manifest: PluginManifest): ReadonlySet<string> => {
  const paths = new Set(collectDeclaredWebAssetPaths(manifest));
  if (manifest.server !== undefined) paths.delete(manifest.server.entry);
  return paths;
};

const parseStoredManifest = (
  manifestJson: string,
): { readonly manifest: PluginManifest | null; readonly diagnostics: readonly PluginDiagnosticItem[] } => {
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

  const unsupportedVersion = readUnsupportedManifestSchemaVersion(raw);
  if (unsupportedVersion !== null) {
    return {
      manifest: null,
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_SCHEMA',
        message: `Stored plugin targets manifest schemaVersion ${unsupportedVersion}, but host requires schemaVersion ${PLUGIN_MANIFEST_SCHEMA_VERSION}.`,
      }],
    };
  }

  const parsed = pluginManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues[0]?.message ?? parsed.error.message;
    return {
      manifest: null,
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_SCHEMA',
        message: `Stored plugin manifest is incompatible with host schema: ${detail}`,
      }],
    };
  }

  return { manifest: parsed.data, diagnostics: [] };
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

const buildReport = (
  meta: ReportMetadata,
  fields: {
    readonly manifest: PluginManifest | null;
    readonly serverStatus: PluginServerStatus;
    readonly webStatus: PluginWebStatus;
    readonly status?: PluginOverallStatus;
    readonly inUse?: readonly PluginUsageRef[];
    readonly brokenContributions?: readonly PluginBrokenContribution[];
    readonly diagnostics?: readonly PluginDiagnosticItem[];
  },
): PluginRuntimeReport => {
  const brokenContributions = fields.brokenContributions ?? [];
  return {
    id: meta.id,
    name: meta.name,
    version: meta.version,
    sha256: meta.sha256,
    enabled: meta.enabled,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    manifest: fields.manifest,
    serverStatus: fields.serverStatus,
    webStatus: fields.webStatus,
    status: fields.status ?? computePluginOverallStatus(
      meta.enabled,
      fields.serverStatus,
      fields.webStatus,
      brokenContributions.length > 0,
    ),
    overridesBuiltins: computeOverridesBuiltins(fields.manifest),
    inUse: fields.inUse ?? [],
    brokenContributions,
    diagnostics: fields.diagnostics ?? [],
  };
};

export class PluginManager {
  private readonly upstreamDriver: UpstreamPluginDriver;
  private readonly hostCompatTable: HostCompatTable;
  private readonly reports = new Map<string, PluginRuntimeReport>();
  private readonly webAssetCache = new Map<string, ReadonlyMap<string, Uint8Array>>();
  // Insertion order tracks LRU -> MRU for bounded active server plugins on
  // memory-constrained runtimes such as Cloudflare Workers.
  private readonly activeServerSha = new Map<string, string>();
  private syncChain: Promise<void> = Promise.resolve();

  constructor(
    controlPlaneRegistry: UpstreamControlPlaneRegistry,
    options: PluginManagerOptions = {},
  ) {
    this.upstreamDriver = new UpstreamPluginDriver(controlPlaneRegistry);
    this.hostCompatTable = options.hostCompatTable ?? HOST_COMPAT_TABLE;
  }

  loadAllEnabled(
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<readonly PluginRuntimeReport[]> {
    return this.enqueueSync(() => this.runLoadAllEnabled(repo, fileStore));
  }

  reconcileActivePlugins(repo: Pick<Repo, 'plugins'>): Promise<void> {
    return this.enqueueSync(async () => {
      const records = await repo.plugins.list();
      this.reconcileAgainstRecords(records);
    });
  }

  syncActivePlugins(
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
    options: { readonly requiredKinds?: readonly string[] } = {},
  ): Promise<void> {
    return this.enqueueSync(() => this.runSyncActivePlugins(repo, fileStore, options));
  }

  async ensureKindsActive(
    kinds: readonly string[],
    resolveBindings: () => {
      readonly repo: Pick<Repo, 'plugins' | 'upstreams'>;
      readonly fileStore: FileStore;
    },
  ): Promise<void> {
    if (kinds.length === 0 || getPluginServerLoader()?.maxActivePlugins === undefined) return;
    const { repo, fileStore } = resolveBindings();
    await this.syncActivePlugins(repo, fileStore, { requiredKinds: kinds });
  }

  getActiveServerPluginIdsForTesting(): readonly string[] {
    return [...this.activeServerSha.keys()];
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
        const identity = manifest ?? unpacked.rawIdentity;
        const hasServerError = unpacked.diagnostics.some(d => d.side === 'server' && d.severity === 'error');
        const hasWebError = unpacked.diagnostics.some(d => d.side === 'web' && d.severity === 'error');
        const serverStatus: PluginServerStatus = manifest === null
          ? 'incompatible'
          : (manifest.server === undefined ? 'not-provided' : (hasServerError ? 'incompatible' : 'active'));
        const webStatus: PluginWebStatus = manifest === null
          ? 'not-provided'
          : (manifest.web === undefined ? 'not-provided' : (hasWebError ? 'incompatible' : 'compatible'));
        return buildReport({
          id: identity?.id ?? '',
          name: identity?.name ?? '',
          version: identity?.version ?? '',
          sha256: unpacked.sha256,
          enabled: true,
          createdAt: now,
          updatedAt: now,
        }, {
          manifest,
          serverStatus,
          webStatus,
          status: 'incompatible',
          inUse: manifest !== null ? await this.upstreamDriver.inspectUsage(manifest, repo) : [],
          diagnostics: unpacked.diagnostics,
        });
      }
      throw new PluginOperationError(400, unpacked.error, { diagnostics: unpacked.diagnostics });
    }

    const { archive } = unpacked;
    const { manifest } = archive;
    let inUse = await this.upstreamDriver.inspectUsage(manifest, repo);

    if (options?.existingPluginId !== undefined && manifest.id !== options.existingPluginId) {
      throw new PluginOperationError(
        409,
        `Archive plugin id "${manifest.id}" does not match target plugin "${options.existingPluginId}".`,
      );
    }

    const existing = await repo.plugins.getById(options?.existingPluginId ?? manifest.id);
    if (existing !== null) {
      const oldUsage = await this.assertUpgradeAllowed(existing, manifest, repo);
      if (oldUsage !== null) inUse = oldUsage;
    }

    return await this.evaluateArchive(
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
      'preflight',
    );
  }

  install(
    bytes: Uint8Array,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<PluginRuntimeReport> {
    return this.enqueueSync(() => this.runInstall(bytes, repo, fileStore));
  }

  upgrade(
    pluginId: string,
    bytes: Uint8Array,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<PluginRuntimeReport> {
    return this.enqueueSync(() => this.runUpgrade(pluginId, bytes, repo, fileStore));
  }

  setEnabled(
    pluginId: string,
    enabled: boolean,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<PluginRuntimeReport> {
    return this.enqueueSync(() => this.runSetEnabled(pluginId, enabled, repo, fileStore));
  }

  uninstall(
    pluginId: string,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<void> {
    return this.enqueueSync(() => this.runUninstall(pluginId, repo, fileStore));
  }

  private enqueueSync<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.syncChain.then(fn);
    this.syncChain = next.then(() => {}, () => {});
    return next;
  }

  private async runLoadAllEnabled(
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
        // Boot isolation: one throwing plugin must not block startup or siblings.
        this.deactivateServerPlugin(record.id);
        const fallback = this.buildCrashFallbackReport(record, error);
        this.reports.set(record.id, fallback);
        results.push(fallback);
      }
    }

    return results;
  }

  private async runInstall(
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

    this.populateWebAssetCache(record.id, record.sha256, manifest, archive.entries);
    const inUse = await this.upstreamDriver.inspectUsage(manifest, repo);
    const report = await this.evaluateArchive(record, archive, inUse, 'activate');
    this.reports.set(record.id, report);
    return report;
  }

  private async runUpgrade(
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

    await this.assertUpgradeAllowed(existing, manifest, repo);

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
    this.populateWebAssetCache(nextRecord.id, nextRecord.sha256, manifest, archive.entries);

    const inUse = await this.upstreamDriver.inspectUsage(manifest, repo);
    const report = nextRecord.enabled
      ? await this.evaluateArchive(nextRecord, archive, inUse, 'activate')
      : await this.buildDisabledReport(nextRecord, repo);
    this.reports.set(nextRecord.id, report);

    if (existing.archiveKey !== archiveKey) {
      await fileStore.deleteKeys([existing.archiveKey]);
    }

    return report;
  }

  private async runSetEnabled(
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
      this.deactivateServerPlugin(pluginId);
      const report = await this.buildDisabledReport(updated, repo);
      this.reports.set(pluginId, report);
      return report;
    }

    const report = await this.activateStoredRecord(updated, repo, fileStore);
    this.reports.set(pluginId, report);
    return report;
  }

  private async runUninstall(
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
      const inUse = await this.upstreamDriver.inspectUsage(parsed.manifest, repo);
      if (inUse.length > 0) {
        throw new PluginOperationError(
          409,
          `Plugin "${pluginId}" cannot be uninstalled while in use by ${inUse.length} upstream(s).`,
          { inUse },
        );
      }
    }

    this.deactivateServerPlugin(pluginId);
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
        const inUse = cached.manifest !== null ? await this.upstreamDriver.inspectUsage(cached.manifest, repo) : [];
        reports.push({
          ...cached,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          inUse,
        });
        continue;
      }

      reports.push(
        record.enabled
          ? await this.buildBaselineStoredReport(record, repo)
          : await this.buildDisabledReport(record, repo),
      );
    }
    return reports;
  }

  async getWebRuntimeResponse(repo: Pick<Repo, 'plugins' | 'upstreams'>): Promise<PluginWebRuntimeResponse> {
    const reports = await this.listReports(repo);
    const plugins: PluginWebRuntimeEntry[] = [];

    for (const report of reports) {
      if (!report.enabled) continue;
      const { manifest } = report;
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
        entryUrl: webLoadable ? buildPluginWebAssetUrl(report.id, report.sha256, manifest.web!.entry) : null,
        styleUrls: webLoadable
          ? (manifest.web!.styles ?? []).map(stylePath => buildPluginWebAssetUrl(report.id, report.sha256, stylePath))
          : [],
        localeUrls: webLoadable
          ? Object.fromEntries(
              Object.entries(manifest.web!.locales ?? {}).map(([locale, localePath]) => [
                locale,
                buildPluginWebAssetUrl(report.id, report.sha256, localePath),
              ]),
            )
          : {},
        diagnostics: webDiagnostics,
      });
    }

    return { plugins };
  }

  async readArchive(
    pluginId: string,
    repo: Pick<Repo, 'plugins'>,
    fileStore: FileStore,
  ): Promise<PluginArchiveDownload | null> {
    const record = await repo.plugins.getById(pluginId);
    if (record === null) return null;

    const bytes = await fileStore.get(record.archiveKey);
    if (bytes === null) return null;

    const safeVersion = record.version.replace(/[^a-zA-Z0-9._-]+/g, '_');
    return {
      bytes,
      filename: `${record.id}-${safeVersion}${PLUGIN_ARCHIVE_EXTENSION}`,
    };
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
      cachedAssets = this.populateWebAssetCache(pluginId, sha256, parsed.manifest, unpacked.entries);
    }

    const bytes = cachedAssets.get(assetPath);
    if (bytes === undefined) {
      throw new Error(`Plugin "${pluginId}" web asset cache is missing declared path "${assetPath}"`);
    }

    return {
      bytes,
      contentType: contentTypeForAssetPath(assetPath),
    };
  }

  resetForTesting(): void {
    const activeIds = new Set([...this.reports.keys(), ...this.activeServerSha.keys()]);
    this.reports.clear();
    this.webAssetCache.clear();
    this.syncChain = Promise.resolve();
    for (const pluginId of activeIds) {
      this.deactivateServerPlugin(pluginId);
    }
  }

  private deactivateServerPlugin(pluginId: string): void {
    this.upstreamDriver.deactivatePlugin(pluginId);
    this.activeServerSha.delete(pluginId);
  }

  private recordActiveServerPlugin(pluginId: string, sha256: string): void {
    this.activeServerSha.delete(pluginId);
    this.activeServerSha.set(pluginId, sha256);
    const maxActive = getPluginServerLoader()?.maxActivePlugins;
    if (maxActive === undefined) return;
    while (this.activeServerSha.size > maxActive) {
      const victimId = this.activeServerSha.keys().next().value;
      if (victimId === undefined) break;
      this.deactivateServerPlugin(victimId);
    }
  }

  private reconcileAgainstRecords(records: readonly StoredPluginRecord[]): void {
    const byId = new Map(records.map(record => [record.id, record]));
    const currentCacheKeys = new Set(records.map(record => this.cacheKey(record.id, record.sha256)));

    for (const [activeId, activeSha] of [...this.activeServerSha.entries()]) {
      const record = byId.get(activeId);
      if (record === undefined || !record.enabled || record.sha256 !== activeSha) {
        this.deactivateServerPlugin(activeId);
        if (record === undefined) this.reports.delete(activeId);
      }
    }

    for (const key of [...this.webAssetCache.keys()]) {
      if (!currentCacheKeys.has(key)) this.webAssetCache.delete(key);
    }
  }

  private async runSyncActivePlugins(
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
    options: { readonly requiredKinds?: readonly string[] },
  ): Promise<void> {
    const records = await repo.plugins.list();
    this.reconcileAgainstRecords(records);

    const enabledServerRecords: Array<{ readonly record: StoredPluginRecord; readonly manifest: PluginManifest }> = [];
    for (const record of records) {
      if (!record.enabled) continue;
      const parsed = parseStoredManifest(record.manifestJson);
      if (parsed.manifest?.server !== undefined) {
        enabledServerRecords.push({ record, manifest: parsed.manifest });
      }
    }
    if (enabledServerRecords.length === 0) return;

    const neededKinds = options.requiredKinds !== undefined
      ? new Set(options.requiredKinds)
      : new Set((await repo.upstreams.listMeta()).map(upstream => upstream.kind));
    if (neededKinds.size === 0) return;

    const alreadyActive: StoredPluginRecord[] = [];
    const missing: StoredPluginRecord[] = [];
    for (const { record, manifest } of enabledServerRecords) {
      const matchesNeededKind = (manifest.contributions.upstreams ?? [])
        .some(contribution => neededKinds.has(contribution.kind));
      if (!matchesNeededKind) continue;

      if (this.activeServerSha.get(record.id) === record.sha256) {
        alreadyActive.push(record);
      } else {
        missing.push(record);
      }
    }

    // Promote every already-active matching plugin to MRU before activating
    // missing ones so LRU eviction only targets non-matching plugins.
    for (const record of alreadyActive) {
      this.activeServerSha.delete(record.id);
      this.activeServerSha.set(record.id, record.sha256);
    }

    const maxActive = getPluginServerLoader()?.maxActivePlugins;
    let activeMatched = alreadyActive.length;

    for (const record of missing) {
      if (options.requiredKinds === undefined && maxActive !== undefined && activeMatched >= maxActive) {
        break;
      }
      try {
        const report = await this.activateStoredRecord(record, repo, fileStore);
        this.reports.set(record.id, report);
        if (this.activeServerSha.get(record.id) === record.sha256) {
          activeMatched += 1;
        }
      } catch (error) {
        this.deactivateServerPlugin(record.id);
        this.reports.set(record.id, this.buildCrashFallbackReport(record, error));
      }
    }
  }

  private cacheKey(pluginId: string, sha256: string): string {
    return `${pluginId}:${sha256}`;
  }

  private populateWebAssetCache(
    pluginId: string,
    sha256: string,
    manifest: PluginManifest,
    entries: ReadonlyMap<string, Uint8Array>,
  ): ReadonlyMap<string, Uint8Array> {
    const allowed = declaredWebAssetPaths(manifest);
    const assets = new Map<string, Uint8Array>();
    for (const path of allowed) {
      const entry = entries.get(path);
      if (entry === undefined) {
        throw new Error(`Plugin "${pluginId}" archive is missing declared web asset "${path}"`);
      }
      assets.set(path, entry);
    }
    if (assets.size > 0) {
      const key = this.cacheKey(pluginId, sha256);
      this.webAssetCache.delete(key);
      this.webAssetCache.set(key, assets);
      const maxActive = getPluginServerLoader()?.maxActivePlugins;
      if (maxActive !== undefined) {
        while (this.webAssetCache.size > maxActive) {
          const oldestKey = this.webAssetCache.keys().next().value;
          if (oldestKey === undefined) break;
          this.webAssetCache.delete(oldestKey);
        }
      }
    }
    return assets;
  }

  private async assertUpgradeAllowed(
    existing: StoredPluginRecord,
    nextManifest: PluginManifest,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<readonly PluginUsageRef[] | null> {
    const parsedOld = parseStoredManifest(existing.manifestJson);
    if (parsedOld.manifest === null) return null;
    const oldUsage = await this.upstreamDriver.inspectUsage(parsedOld.manifest, repo);
    const check = this.upstreamDriver.validateUpgrade(nextManifest, oldUsage);
    if (!check.ok) {
      throw new PluginOperationError(409, check.error, { inUse: check.inUse });
    }
    return oldUsage;
  }

  private async activateStoredRecord(
    record: StoredPluginRecord,
    repo: Pick<Repo, 'plugins' | 'upstreams'>,
    fileStore: FileStore,
  ): Promise<PluginRuntimeReport> {
    const archiveBytes = await fileStore.get(record.archiveKey);
    const parsedStored = parseStoredManifest(record.manifestJson);
    const storedManifest = parsedStored.manifest;
    const inUse = storedManifest !== null ? await this.upstreamDriver.inspectUsage(storedManifest, repo) : [];

    if (archiveBytes === null) {
      this.deactivateServerPlugin(record.id);
      const serverStatus: PluginServerStatus = storedManifest?.server === undefined && storedManifest !== null
        ? 'not-provided'
        : 'failed';
      const webStatus: PluginWebStatus = storedManifest?.web === undefined
        ? 'not-provided'
        : 'incompatible';
      return buildReport(record, {
        manifest: storedManifest,
        serverStatus,
        webStatus,
        inUse,
        diagnostics: [
          ...parsedStored.diagnostics,
          {
            side: 'server',
            severity: 'error',
            code: 'LOAD_THROW',
            message: `Plugin archive "${record.archiveKey}" is missing from file store.`,
            detail: record.archiveKey,
          },
        ],
      });
    }

    const unpacked = await unpackAndAuditPluginArchive(archiveBytes);
    if (!unpacked.ok) {
      this.deactivateServerPlugin(record.id);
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
      return buildReport(record, {
        manifest,
        serverStatus,
        webStatus,
        status: 'incompatible',
        inUse,
        diagnostics,
      });
    }

    this.populateWebAssetCache(record.id, record.sha256, unpacked.archive.manifest, unpacked.archive.entries);
    return await this.evaluateArchive(record, unpacked.archive, inUse, 'activate');
  }

  private async evaluateServerSide(
    pluginId: string,
    archive: UnpackedPluginArchive,
    mode: 'preflight' | 'activate',
  ): Promise<ServerEvaluationResult> {
    const { manifest } = archive;
    const deactivateIfLive = (): void => {
      if (mode === 'activate') this.deactivateServerPlugin(pluginId);
    };

    if (manifest.server === undefined) {
      deactivateIfLive();
      return { serverStatus: 'not-provided', brokenContributions: [], diagnostics: [] };
    }

    const serverCompatDiags = evaluateHostCompatSide('server', manifest.hostCompat, this.hostCompatTable);
    if (serverCompatDiags.some(item => item.severity === 'error')) {
      deactivateIfLive();
      return { serverStatus: 'incompatible', brokenContributions: [], diagnostics: serverCompatDiags };
    }

    const loader = getPluginServerLoader();
    if (loader === null) {
      deactivateIfLive();
      return {
        serverStatus: 'failed',
        brokenContributions: [],
        diagnostics: [
          ...serverCompatDiags,
          {
            side: 'server',
            severity: 'error',
            code: 'LOAD_THROW',
            message: 'Plugin server runtime is not supported on this platform.',
          },
        ],
      };
    }

    if (archive.serverSource === undefined) {
      throw new Error(`Unpacked plugin archive "${pluginId}" is missing decoded server source`);
    }

    let loadedModule;
    try {
      loadedModule = await loader.loadServerModule({
        pluginId,
        sha256: archive.sha256,
        source: archive.serverSource,
        hostImport: HOST_SERVER_IMPORT,
      });
    } catch (error) {
      deactivateIfLive();
      const detail = errorMessage(error);
      return {
        serverStatus: 'failed',
        brokenContributions: [],
        diagnostics: [
          ...serverCompatDiags,
          {
            side: 'server',
            severity: 'error',
            code: 'LOAD_THROW',
            message: `Failed to load plugin server module: ${detail}`,
            detail,
          },
        ],
      };
    }

    const collectedUpstreams: AnyUpstreamControlPlaneRegistration[] = [];
    const ctx: ServerPluginContext = {
      pluginId,
      registerUpstream: registration => {
        collectedUpstreams.push(registration);
      },
    };

    try {
      await loadedModule.setup(ctx);
    } catch (error) {
      deactivateIfLive();
      const detail = errorMessage(error);
      return {
        serverStatus: 'failed',
        brokenContributions: [],
        diagnostics: [
          ...serverCompatDiags,
          {
            side: 'server',
            severity: 'error',
            code: 'SETUP_THROW',
            message: `Plugin setup() threw an error: ${detail}`,
            detail,
          },
        ],
      };
    }

    const activation = mode === 'activate'
      ? this.upstreamDriver.activatePlugin(pluginId, manifest, collectedUpstreams)
      : this.upstreamDriver.preflightPlugin(pluginId, manifest, collectedUpstreams);
    const serverStatus: PluginServerStatus = activation.declaredCount > 0 && activation.activeCount === 0
      ? 'failed'
      : 'active';
    if (mode === 'activate') {
      if (serverStatus === 'active') {
        this.recordActiveServerPlugin(pluginId, archive.sha256);
      } else {
        this.deactivateServerPlugin(pluginId);
      }
    }

    return {
      serverStatus,
      brokenContributions: activation.brokenContributions,
      diagnostics: [...serverCompatDiags, ...activation.diagnostics],
    };
  }

  private async evaluateArchive(
    record: StoredPluginRecord,
    archive: UnpackedPluginArchive,
    inUse: readonly PluginUsageRef[],
    mode: 'preflight' | 'activate',
  ): Promise<PluginRuntimeReport> {
    const { manifest } = archive;
    const webEval = evaluateWebStatus(true, manifest, this.hostCompatTable);
    const serverEval = await this.evaluateServerSide(record.id, archive, mode);

    return buildReport(record, {
      manifest,
      serverStatus: serverEval.serverStatus,
      webStatus: webEval.status,
      inUse,
      brokenContributions: serverEval.brokenContributions,
      diagnostics: [...webEval.diagnostics, ...serverEval.diagnostics],
    });
  }

  private async buildDisabledReport(
    record: StoredPluginRecord,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<PluginRuntimeReport> {
    const parsed = parseStoredManifest(record.manifestJson);
    const { manifest } = parsed;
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
    const inUse = manifest !== null ? await this.upstreamDriver.inspectUsage(manifest, repo) : [];

    return buildReport({ ...record, enabled: false }, {
      manifest,
      serverStatus,
      webStatus,
      inUse,
      diagnostics,
    });
  }

  private async buildBaselineStoredReport(
    record: StoredPluginRecord,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<PluginRuntimeReport> {
    const parsed = parseStoredManifest(record.manifestJson);
    const { manifest } = parsed;
    if (manifest === null) {
      return buildReport(record, {
        manifest: null,
        serverStatus: 'incompatible',
        webStatus: 'not-provided',
        diagnostics: parsed.diagnostics,
      });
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
      const hasError = serverDiags.some(item => item.severity === 'error');
      serverStatus = hasError
        ? 'incompatible'
        : (getPluginServerLoader()?.maxActivePlugins !== undefined ? 'active' : 'failed');
    }

    return buildReport(record, {
      manifest,
      serverStatus,
      webStatus: webEval.status,
      inUse: await this.upstreamDriver.inspectUsage(manifest, repo),
      diagnostics,
    });
  }

  private buildCrashFallbackReport(record: StoredPluginRecord, error: unknown): PluginRuntimeReport {
    const parsed = parseStoredManifest(record.manifestJson);
    const { manifest } = parsed;
    const serverStatus: PluginServerStatus = manifest?.server === undefined && manifest !== null
      ? 'not-provided'
      : 'failed';
    const webStatus: PluginWebStatus = manifest?.web === undefined
      ? 'not-provided'
      : 'incompatible';
    const detail = errorMessage(error);
    return buildReport(record, {
      manifest,
      serverStatus,
      webStatus,
      status: 'incompatible',
      diagnostics: [
        ...parsed.diagnostics,
        {
          side: 'server',
          severity: 'error',
          code: 'LOAD_THROW',
          message: `Unexpected error while loading plugin "${record.id}": ${detail}`,
          detail,
        },
      ],
    });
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

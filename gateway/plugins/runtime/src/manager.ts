import {
  unpackAndAuditPluginArchive,
  unpackPluginArchiveEntries,
  type UnpackedPluginArchive,
} from './archive.ts';
import type {
  ContributionSetupSession,
  PluginContributionDriver,
  PluginManifestEntry,
} from './contribution-driver.ts';
import { HOST_SERVER_IMPORT } from './host-modules.ts';
import {
  buildReport,
  buildStoredReport,
  evaluateWebStatus,
  isArchiveLevelIncompatible,
  parseStoredManifest,
  sameStoredServerEvaluation,
} from './report.ts';
import { requirePluginServerLoader } from './server-loader.ts';
import {
  contentTypeForAssetPath,
  declaredWebAssetPaths,
  DEFAULT_MAX_CACHED_WEB_ASSET_PLUGINS,
  PluginWebAssetCache,
  type PluginWebAsset,
} from './web-assets.ts';
import {
  computeServerCompatFingerprint,
  evaluateHostCompatSide,
  HOST_COMPAT_TABLE,
  isValidPluginArchivePath,
  PLUGIN_ARCHIVE_EXTENSION,
  type HostCompatTable,
  type PluginBaseContext,
  type PluginDiagnosticItem,
  type PluginManifest,
  type PluginRuntimeReport,
  type PluginServerStatus,
  type PluginUsageRef,
  type PluginWebRuntimeEntry,
  type PluginWebRuntimeResponse,
  type PluginWebStatus,
} from '@floway-dev/gateway-plugins-shared';
import type {
  Repo,
  StoredPluginRecord,
  StoredPluginServerEvaluation,
  StoredPluginServerStatus,
} from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';

export type PluginOperationErrorStatus = 400 | 404 | 409;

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

export type PluginActivationMode = 'eager' | 'lazy';

export interface PluginManagerOptions {
  readonly hostCompatTable?: HostCompatTable;
  readonly activationMode?: PluginActivationMode;
  readonly maxActiveServerPlugins?: number;
  readonly maxCachedWebAssetPlugins?: number;
}

export interface InstallOrUpdatePluginResult {
  readonly report: PluginRuntimeReport;
  readonly created: boolean;
}

export type PluginWebAssetUrlBuilder = (
  pluginId: string,
  sha256: string,
  assetPath: string,
) => string;

interface PluginArchiveDownload {
  readonly bytes: Uint8Array;
  readonly filename: string;
}

interface ServerEvaluationOutcome {
  readonly serverStatus: PluginServerStatus;
  readonly persistedStatus: StoredPluginServerStatus;
  readonly hasPartialErrors: boolean;
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly dirtyDrivers: ReadonlySet<PluginContributionDriver>;
}

const EMPTY_PLUGIN_ID_SET: ReadonlySet<string> = new Set();

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const archiveKeyFor = (pluginId: string, sha256: string): string =>
  `plugins/${pluginId}/${sha256}${PLUGIN_ARCHIVE_EXTENSION}`;

const serializeDiagnosticsOrNull = (diagnostics: readonly PluginDiagnosticItem[]): string | null =>
  diagnostics.length > 0 ? JSON.stringify(diagnostics) : null;

const buildPersistedEvaluation = (
  manifest: PluginManifest,
  persistedStatus: StoredPluginServerStatus,
  serverDiagnostics: readonly PluginDiagnosticItem[],
  hostCompatTable: HostCompatTable,
): StoredPluginServerEvaluation => ({
  serverStatus: persistedStatus,
  serverDiagnosticsJson: serializeDiagnosticsOrNull(serverDiagnostics),
  serverCompatFingerprint: computeServerCompatFingerprint(manifest.hostCompat, hostCompatTable),
});

export class PluginManager {
  private readonly drivers: readonly PluginContributionDriver[];
  private readonly hostCompatTable: HostCompatTable;
  private readonly activationMode: PluginActivationMode;
  private readonly maxActiveServerPlugins: number;
  private readonly webAssetCache: PluginWebAssetCache;
  private readonly reports = new Map<string, PluginRuntimeReport>();
  // Insertion order reflects recency for LRU server plugin eviction.
  private readonly activeServerPlugins = new Map<string, string>();
  private readonly activeLeases = new Map<string, number>();
  private syncChain: Promise<unknown> = Promise.resolve();

  constructor(
    drivers: readonly PluginContributionDriver[] = [],
    options: PluginManagerOptions = {},
  ) {
    this.drivers = [...drivers];
    this.hostCompatTable = options.hostCompatTable ?? HOST_COMPAT_TABLE;
    this.activationMode = options.activationMode ?? 'eager';
    this.maxActiveServerPlugins = options.maxActiveServerPlugins ?? Number.POSITIVE_INFINITY;
    this.webAssetCache = new PluginWebAssetCache(
      options.maxCachedWebAssetPlugins ?? DEFAULT_MAX_CACHED_WEB_ASSET_PLUGINS,
    );
  }

  async loadAllEnabled(
    repo: Repo,
    fileStore: FileStore,
  ): Promise<readonly PluginRuntimeReport[]> {
    return await this.enqueueSync(async () => {
      const records = await repo.plugins.list();
      const dirtyDrivers = this.reconcileRuntimeAgainstRecords(records);

      const manifestsById = new Map<string, PluginManifest>();
      for (const record of records) {
        const parsed = parseStoredManifest(record.manifestJson);
        if (parsed.manifest !== null) manifestsById.set(record.id, parsed.manifest);
      }
      const usageByPluginId = await this.inspectUsageBatch(manifestsById, repo);

      const results: PluginRuntimeReport[] = [];
      const activatedByDriver = new Map<PluginContributionDriver, string[]>();

      for (const record of records) {
        const inUse = usageByPluginId.get(record.id) ?? [];
        if (!record.enabled) {
          this.deactivatePluginAcrossDrivers(record.id, dirtyDrivers);
          const report = buildStoredReport(record, this.hostCompatTable, inUse);
          this.reports.set(record.id, report);
          results.push(report);
          continue;
        }

        if (this.activationMode === 'lazy') {
          const report = buildStoredReport(record, this.hostCompatTable, inUse);
          this.reports.set(record.id, report);
          results.push(report);
          continue;
        }

        try {
          const activated = await this.activateStoredRecordUnlocked(record, inUse, repo, fileStore, {
            deferCommit: true,
          });
          for (const driver of activated.dirtyDrivers) {
            dirtyDrivers.add(driver);
            let list = activatedByDriver.get(driver);
            if (list === undefined) {
              list = [];
              activatedByDriver.set(driver, list);
            }
            list.push(record.id);
          }
          for (const evictedDriver of this.evictUnleasedServerPluginsIfNeeded(new Set([record.id]))) {
            dirtyDrivers.add(evictedDriver);
          }
          this.reports.set(record.id, activated.report);
          results.push(activated.report);
        } catch (error) {
          // Boot isolation: one throwing plugin must not block startup or siblings.
          console.error(`[plugins] unexpected error while loading plugin "${record.id}":`, error);
          this.deactivatePluginAcrossDrivers(record.id, dirtyDrivers);
          const fallback = this.buildCrashFallbackReport(record, inUse, error);
          await this.persistServerEvaluationBestEffort(repo, record, fallback);
          this.reports.set(record.id, fallback);
          results.push(fallback);
        }
      }

      this.commitBatchedDrivers(dirtyDrivers, activatedByDriver, results);
      return results;
    });
  }

  async validateArchive(
    bytes: Uint8Array,
    repo: Repo,
  ): Promise<PluginRuntimeReport> {
    return await this.enqueueSync(async () => {
      const now = new Date().toISOString();
      const unpacked = await unpackAndAuditPluginArchive(bytes);
      if (!unpacked.ok) {
        const manifest = unpacked.manifest ?? null;
        const rawIdentity = unpacked.rawIdentity ?? null;
        if (unpacked.diagnostics.length === 0 || (manifest === null && rawIdentity === null)) {
          throw new PluginOperationError(400, unpacked.error, { diagnostics: unpacked.diagnostics });
        }

        const identity = manifest ?? rawIdentity!;
        const existing = await repo.plugins.getById(identity.id);
        let inUse: readonly PluginUsageRef[] = [];
        if (existing !== null) {
          const oldUsage = await this.assertUpdateAllowed(existing, manifest, repo);
          if (oldUsage !== null) inUse = oldUsage;
        } else if (manifest !== null) {
          inUse = await this.inspectUsageSingle(manifest, repo);
        }

        return this.buildTier2Report({
          id: identity.id,
          name: identity.name,
          version: identity.version,
          sha256: unpacked.sha256,
          enabled: true,
          createdAt: now,
          updatedAt: now,
        }, manifest, unpacked.diagnostics, inUse);
      }

      const { archive } = unpacked;
      const { manifest } = archive;
      let inUse = await this.inspectUsageSingle(manifest, repo);

      const existing = await repo.plugins.getById(manifest.id);
      if (existing !== null) {
        const oldUsage = await this.assertUpdateAllowed(existing, manifest, repo);
        if (oldUsage !== null) inUse = oldUsage;
      }

      const evaluated = await this.evaluateArchive(
        {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          sha256: archive.sha256,
          archiveKey: archiveKeyFor(manifest.id, archive.sha256),
          manifestJson: JSON.stringify(manifest),
          enabled: true,
          serverStatus: null,
          serverDiagnosticsJson: null,
          serverCompatFingerprint: null,
          createdAt: now,
          updatedAt: now,
        },
        archive,
        inUse,
        'preflight',
      );
      return evaluated.report;
    });
  }

  async installOrUpdate(
    bytes: Uint8Array,
    repo: Repo,
    fileStore: FileStore,
  ): Promise<InstallOrUpdatePluginResult> {
    return await this.enqueueSync(async () => {
      const loader = requirePluginServerLoader();

      const unpacked = await unpackAndAuditPluginArchive(bytes);
      if (!unpacked.ok) {
        const manifest = unpacked.manifest ?? null;
        const rawIdentity = unpacked.rawIdentity ?? null;
        if (unpacked.diagnostics.length === 0 || (manifest === null && rawIdentity === null)) {
          throw new PluginOperationError(400, unpacked.error, { diagnostics: unpacked.diagnostics });
        }

        return await this.installOrUpdateTier2(
          bytes,
          unpacked.sha256,
          manifest,
          manifest ?? rawIdentity!,
          manifest !== null ? JSON.stringify(manifest) : unpacked.rawManifestJson!,
          unpacked.diagnostics,
          repo,
          fileStore,
        );
      }

      const { archive } = unpacked;
      const { manifest, sha256 } = archive;
      const existing = await repo.plugins.getById(manifest.id);
      if (existing !== null) {
        await this.assertUpdateAllowed(existing, manifest, repo);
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
        enabled: existing?.enabled ?? true,
        serverStatus: null,
        serverDiagnosticsJson: null,
        serverCompatFingerprint: null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };

      await this.persistArchiveAndRecord(existing, nextRecord, bytes, repo, fileStore);

      if (existing !== null && existing.sha256 !== sha256) {
        this.webAssetCache.delete(existing.id, existing.sha256);
      }
      if (manifest.web !== undefined) {
        this.webAssetCache.populate(nextRecord.id, nextRecord.sha256, manifest, archive.entries);
      }

      const inUse = await this.inspectUsageSingle(manifest, repo);
      let report: PluginRuntimeReport;

      if (!nextRecord.enabled) {
        const dirtyDrivers = new Set<PluginContributionDriver>();
        this.deactivatePluginAcrossDrivers(nextRecord.id, dirtyDrivers);
        this.commitDrivers(dirtyDrivers);
        report = buildStoredReport(nextRecord, this.hostCompatTable, inUse);
      } else if (this.activationMode === 'lazy') {
        const dirtyDrivers = new Set<PluginContributionDriver>();
        this.deactivatePluginAcrossDrivers(nextRecord.id, dirtyDrivers);
        this.commitDrivers(dirtyDrivers);

        const evaluated = await this.evaluateArchive(nextRecord, archive, inUse, 'preflight');
        await repo.plugins.updateServerEvaluation(nextRecord.id, nextRecord.sha256, evaluated.evaluation);
        const lazyServerStatus: PluginServerStatus = evaluated.report.serverStatus === 'active'
          ? 'standby'
          : evaluated.report.serverStatus;
        report = buildReport(nextRecord, {
          manifest,
          serverStatus: lazyServerStatus,
          webStatus: evaluated.report.webStatus,
          hasPartialErrors: evaluated.hasPartialErrors,
          inUse,
          diagnostics: evaluated.report.diagnostics,
        });
      } else {
        const evaluated = await this.evaluateArchive(nextRecord, archive, inUse, 'activate');
        await repo.plugins.updateServerEvaluation(nextRecord.id, nextRecord.sha256, evaluated.evaluation);
        const evictedDrivers = this.evictUnleasedServerPluginsIfNeeded(new Set([nextRecord.id]));
        this.commitDrivers(evictedDrivers);
        report = evaluated.report;
      }

      this.reports.set(nextRecord.id, report);

      if (existing !== null && existing.archiveKey !== archiveKey) {
        await fileStore.deleteKeys([existing.archiveKey]);
      }
      if (existing !== null && existing.sha256 !== sha256) {
        await loader.evictServerModule?.(existing.id, existing.sha256);
      }

      return { report, created: existing === null };
    });
  }

  async setEnabled(
    pluginId: string,
    enabled: boolean,
    repo: Repo,
    fileStore: FileStore,
  ): Promise<PluginRuntimeReport> {
    return await this.enqueueSync(async () => {
      const existing = await repo.plugins.getById(pluginId);
      if (existing === null) {
        throw new PluginOperationError(404, `Plugin "${pluginId}" not found.`);
      }

      const now = new Date().toISOString();
      const updatedInDb = await repo.plugins.setEnabled(pluginId, enabled, now);
      if (!updatedInDb) {
        throw new PluginOperationError(404, `Plugin "${pluginId}" not found.`);
      }

      const updated: StoredPluginRecord = { ...existing, enabled, updatedAt: now };

      if (!enabled) {
        const dirtyDrivers = new Set<PluginContributionDriver>();
        this.deactivatePluginAcrossDrivers(pluginId, dirtyDrivers);
        this.commitDrivers(dirtyDrivers);
        this.webAssetCache.evictPlugin(pluginId);

        const parsed = parseStoredManifest(updated.manifestJson);
        const inUse = parsed.manifest !== null
          ? await this.inspectUsageSingle(parsed.manifest, repo)
          : [];
        const report = buildStoredReport(updated, this.hostCompatTable, inUse);
        this.reports.set(pluginId, report);
        return report;
      }

      const parsed = parseStoredManifest(updated.manifestJson);
      const inUse = parsed.manifest !== null
        ? await this.inspectUsageSingle(parsed.manifest, repo)
        : [];
      if (this.activationMode === 'lazy') {
        const dirtyDrivers = new Set<PluginContributionDriver>();
        this.deactivatePluginAcrossDrivers(pluginId, dirtyDrivers);
        this.commitDrivers(dirtyDrivers);
        const evaluated = await this.activateStoredRecordUnlocked(updated, inUse, repo, fileStore, {
          deferCommit: false,
          mode: 'preflight',
        });
        this.reports.set(pluginId, evaluated.report);
        return evaluated.report;
      }
      const activated = await this.activateStoredRecordUnlocked(updated, inUse, repo, fileStore, {
        deferCommit: false,
        mode: 'activate',
      });
      const evictedDrivers = this.evictUnleasedServerPluginsIfNeeded(new Set([pluginId]));
      this.commitDrivers(evictedDrivers);
      this.reports.set(pluginId, activated.report);
      return activated.report;
    });
  }

  async uninstall(
    pluginId: string,
    repo: Repo,
    fileStore: FileStore,
  ): Promise<void> {
    await this.enqueueSync(async () => {
      const existing = await repo.plugins.getById(pluginId);
      if (existing === null) {
        throw new PluginOperationError(404, `Plugin "${pluginId}" not found.`);
      }

      const parsed = parseStoredManifest(existing.manifestJson);
      if (parsed.manifest !== null) {
        const inUse = await this.inspectUsageSingle(parsed.manifest, repo);
        if (inUse.length > 0) {
          throw new PluginOperationError(
            409,
            `Plugin "${pluginId}" cannot be uninstalled while in use by ${inUse.length} resource(s).`,
            { inUse },
          );
        }
      }

      const deleted = await repo.plugins.deleteById(pluginId);
      if (!deleted) {
        throw new PluginOperationError(404, `Plugin "${pluginId}" not found.`);
      }

      const dirtyDrivers = new Set<PluginContributionDriver>();
      this.deactivatePluginAcrossDrivers(pluginId, dirtyDrivers);
      this.commitDrivers(dirtyDrivers);

      this.reports.delete(pluginId);
      this.webAssetCache.evictPlugin(pluginId);
      await requirePluginServerLoader().evictServerModule?.(existing.id, existing.sha256);
      await fileStore.deleteKeys([existing.archiveKey]);
    });
  }

  async listReports(repo: Repo): Promise<PluginRuntimeReport[]> {
    const records = await repo.plugins.list();
    this.reconcileReportsAgainstRecords(records);

    const manifestsById = new Map<string, PluginManifest>();
    for (const record of records) {
      const parsed = parseStoredManifest(record.manifestJson);
      if (parsed.manifest !== null) manifestsById.set(record.id, parsed.manifest);
    }
    const usageByPluginId = await this.inspectUsageBatch(manifestsById, repo);

    const reports: PluginRuntimeReport[] = [];
    for (const record of records) {
      const inUse = usageByPluginId.get(record.id) ?? [];
      const cached = this.reports.get(record.id);
      if (cached !== undefined && cached.sha256 === record.sha256 && cached.enabled === record.enabled) {
        reports.push({
          ...cached,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          inUse,
        });
        continue;
      }

      reports.push(buildStoredReport(record, this.hostCompatTable, inUse));
    }
    return reports;
  }

  async getWebRuntimeResponse(
    repo: Pick<Repo, 'plugins'>,
    buildAssetUrl: PluginWebAssetUrlBuilder,
  ): Promise<PluginWebRuntimeResponse> {
    const records = await repo.plugins.list();
    this.reconcileReportsAgainstRecords(records);

    const plugins: PluginWebRuntimeEntry[] = [];
    for (const record of records) {
      if (!record.enabled) continue;

      const cached = this.reports.get(record.id);
      const report = cached !== undefined && cached.sha256 === record.sha256 && cached.enabled === record.enabled
        ? cached
        : buildStoredReport(record, this.hostCompatTable, []);
      const { manifest } = report;

      if (manifest === null) {
        plugins.push({
          id: report.id,
          name: report.name,
          version: report.version,
          sha256: report.sha256,
          status: 'incompatible',
          serverStatus: report.serverStatus,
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
        serverStatus: report.serverStatus,
        contributions: manifest.contributions,
        entryUrl: webLoadable ? buildAssetUrl(report.id, report.sha256, manifest.web!.entry) : null,
        styleUrls: webLoadable
          ? (manifest.web!.styles ?? []).map(stylePath => buildAssetUrl(report.id, report.sha256, stylePath))
          : [],
        localeUrls: webLoadable
          ? Object.fromEntries(
              Object.entries(manifest.web!.locales ?? {}).map(([locale, localePath]) => [
                locale,
                buildAssetUrl(report.id, report.sha256, localePath),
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
    if (record === null || !record.enabled || record.sha256 !== sha256) return null;
    if (isArchiveLevelIncompatible(record)) return null;

    const parsed = parseStoredManifest(record.manifestJson);
    if (parsed.manifest === null) return null;

    const webEval = evaluateWebStatus(record.enabled, parsed.manifest, this.hostCompatTable);
    if (webEval.status === 'incompatible' || webEval.status === 'not-provided' || webEval.status === 'disabled') {
      return null;
    }

    const allowedPaths = declaredWebAssetPaths(parsed.manifest);
    if (!allowedPaths.has(assetPath)) return null;

    const cached = this.webAssetCache.get(pluginId, sha256, assetPath);
    if (cached !== null) return cached;

    const archiveBytes = await fileStore.get(record.archiveKey);
    if (archiveBytes === null) return null;
    const unpacked = unpackPluginArchiveEntries(archiveBytes);
    if (!unpacked.ok) return null;

    const assets = this.webAssetCache.populate(pluginId, sha256, parsed.manifest, unpacked.entries);
    const bytes = assets.get(assetPath);
    if (bytes === undefined) {
      throw new Error(`Plugin "${pluginId}" web asset cache is missing declared path "${assetPath}"`);
    }

    return this.webAssetCache.get(pluginId, sha256, assetPath) ?? {
      bytes,
      contentType: contentTypeForAssetPath(assetPath),
    };
  }

  acquireActiveLease(pluginIds: readonly string[]): void {
    for (const pluginId of pluginIds) {
      this.activeLeases.set(pluginId, (this.activeLeases.get(pluginId) ?? 0) + 1);
      const activeSha = this.activeServerPlugins.get(pluginId);
      if (activeSha !== undefined) {
        this.touchActiveServerPlugin(pluginId, activeSha);
      }
    }
  }

  releaseActiveLease(pluginIds: readonly string[]): boolean {
    let droppedToZero = false;
    for (const pluginId of pluginIds) {
      const count = (this.activeLeases.get(pluginId) ?? 0) - 1;
      if (count <= 0) {
        this.activeLeases.delete(pluginId);
        droppedToZero = true;
      } else {
        this.activeLeases.set(pluginId, count);
      }
    }
    return droppedToZero;
  }

  async withPluginLease<T>(
    requirements: Readonly<Record<string, readonly string[]>> | undefined,
    resolveBindings: () => { readonly repo: Repo; readonly fileStore: FileStore },
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.activationMode === 'eager') {
      return await fn();
    }

    const leasedIds = await this.enqueueSync(async () => {
      const { repo, fileStore } = resolveBindings();
      const records = await repo.plugins.list();
      const dirtyDrivers = this.reconcileRuntimeAgainstRecords(records);

      const candidateRecords = new Map<string, StoredPluginRecord>();
      const entries: PluginManifestEntry[] = [];
      for (const record of records) {
        if (!record.enabled) continue;
        const parsed = parseStoredManifest(record.manifestJson);
        if (parsed.manifest?.server === undefined) continue;
        candidateRecords.set(record.id, record);
        entries.push({ id: record.id, manifest: parsed.manifest });
      }

      const matchedIdSet = new Set<string>();
      for (const driver of this.drivers) {
        const matched = await driver.resolveMatchingPluginIds(entries, repo, requirements);
        for (const id of matched) matchedIdSet.add(id);
      }

      const matchedIds = [...matchedIdSet];
      for (const pluginId of matchedIds) {
        const record = candidateRecords.get(pluginId);
        if (record === undefined) continue;
        if (this.activeServerPlugins.get(pluginId) === record.sha256) {
          this.touchActiveServerPlugin(pluginId, record.sha256);
          continue;
        }
        try {
          const activated = await this.activateStoredRecordUnlocked(record, [], repo, fileStore, {
            deferCommit: true,
          });
          for (const driver of activated.dirtyDrivers) dirtyDrivers.add(driver);
          this.reports.set(record.id, activated.report);
        } catch (error) {
          console.error(`[plugins] unexpected error while activating leased plugin "${record.id}":`, error);
          this.deactivatePluginAcrossDrivers(record.id, dirtyDrivers);
          const fallback = this.buildCrashFallbackReport(record, [], error);
          await this.persistServerEvaluationBestEffort(repo, record, fallback);
          this.reports.set(record.id, fallback);
        }
      }

      const activeMatchedIds = matchedIds.filter(id => this.activeServerPlugins.has(id));
      for (const evictedDriver of this.evictUnleasedServerPluginsIfNeeded(new Set(activeMatchedIds))) {
        dirtyDrivers.add(evictedDriver);
      }
      if (dirtyDrivers.size > 0) {
        this.commitDrivers(dirtyDrivers);
      }
      this.acquireActiveLease(activeMatchedIds);
      return activeMatchedIds;
    });

    try {
      return await fn();
    } finally {
      const droppedToZero = this.releaseActiveLease(leasedIds);
      if (droppedToZero && this.activeServerPlugins.size > this.maxActiveServerPlugins) {
        await this.enqueueSync(async () => {
          const dirtyDrivers = this.evictUnleasedServerPluginsIfNeeded(EMPTY_PLUGIN_ID_SET);
          if (dirtyDrivers.size > 0) {
            this.commitDrivers(dirtyDrivers);
          }
        });
      }
    }
  }

  getActiveServerPluginIdsForTesting(): readonly string[] {
    return [...this.activeServerPlugins.keys()];
  }

  resetForTesting(): void {
    const pluginIds = new Set<string>([
      ...this.reports.keys(),
      ...this.activeServerPlugins.keys(),
    ]);
    this.reports.clear();
    this.activeServerPlugins.clear();
    this.activeLeases.clear();
    this.webAssetCache.clear();
    const dirtyDrivers = new Set<PluginContributionDriver>();
    for (const pluginId of pluginIds) {
      this.deactivatePluginAcrossDrivers(pluginId, dirtyDrivers);
    }
    this.commitDrivers(dirtyDrivers);
  }

  private enqueueSync<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.syncChain.then(fn, fn);
    this.syncChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private touchActiveServerPlugin(pluginId: string, sha256: string): void {
    this.activeServerPlugins.delete(pluginId);
    this.activeServerPlugins.set(pluginId, sha256);
  }

  private deactivatePluginAcrossDrivers(
    pluginId: string,
    dirtyDrivers: Set<PluginContributionDriver>,
  ): void {
    this.activeServerPlugins.delete(pluginId);
    for (const driver of this.drivers) {
      if (driver.deactivate(pluginId)) {
        dirtyDrivers.add(driver);
      }
    }
  }

  private commitDrivers(dirtyDrivers: ReadonlySet<PluginContributionDriver>): void {
    for (const driver of dirtyDrivers) {
      driver.commitChanges();
    }
  }

  private commitBatchedDrivers(
    dirtyDrivers: ReadonlySet<PluginContributionDriver>,
    activatedByDriver: ReadonlyMap<PluginContributionDriver, readonly string[]>,
    results: PluginRuntimeReport[],
  ): void {
    for (const driver of dirtyDrivers) {
      try {
        driver.commitChanges();
      } catch (error) {
        console.error(`[plugins] driver "${driver.type}" commitChanges() failed during boot:`, error);
        const detail = errorMessage(error);
        const affectedIds = new Set(activatedByDriver.get(driver) ?? []);
        for (const pluginId of affectedIds) {
          driver.deactivate(pluginId);
          this.activeServerPlugins.delete(pluginId);
          const idx = results.findIndex(r => r.id === pluginId);
          if (idx >= 0) {
            const previous = results[idx]!;
            const next = buildReport(previous, {
              manifest: previous.manifest,
              serverStatus: 'failed',
              webStatus: previous.webStatus,
              inUse: previous.inUse,
              diagnostics: [
                ...previous.diagnostics,
                {
                  side: 'server',
                  severity: 'error',
                  code: 'PIPELINE_COMPILE_FAILED',
                  message: `Failed to commit driver "${driver.type}" for plugin "${pluginId}": ${detail}`,
                  detail,
                },
              ],
            });
            results[idx] = next;
            this.reports.set(pluginId, next);
          }
        }
        driver.commitChanges();
      }
    }
  }

  private evictUnleasedServerPluginsIfNeeded(
    protectedIds: ReadonlySet<string>,
  ): Set<PluginContributionDriver> {
    const dirtyDrivers = new Set<PluginContributionDriver>();
    if (!Number.isFinite(this.maxActiveServerPlugins)) return dirtyDrivers;

    while (this.activeServerPlugins.size > this.maxActiveServerPlugins) {
      let victimId: string | null = null;
      for (const candidateId of this.activeServerPlugins.keys()) {
        if (protectedIds.has(candidateId)) continue;
        if ((this.activeLeases.get(candidateId) ?? 0) > 0) continue;
        victimId = candidateId;
        break;
      }
      if (victimId === null) break;

      this.deactivatePluginAcrossDrivers(victimId, dirtyDrivers);
      const cached = this.reports.get(victimId);
      if (cached !== undefined && cached.enabled && cached.serverStatus === 'active') {
        this.reports.set(victimId, buildReport(cached, {
          manifest: cached.manifest,
          serverStatus: 'standby',
          webStatus: cached.webStatus,
          inUse: cached.inUse,
          diagnostics: cached.diagnostics,
        }));
      }
    }

    return dirtyDrivers;
  }

  private reconcileReportsAgainstRecords(records: readonly StoredPluginRecord[]): void {
    const byId = new Map(records.map(record => [record.id, record]));
    for (const [pluginId, cached] of [...this.reports.entries()]) {
      const record = byId.get(pluginId);
      if (record === undefined || record.sha256 !== cached.sha256 || record.enabled !== cached.enabled) {
        this.reports.delete(pluginId);
      }
    }
  }

  private reconcileRuntimeAgainstRecords(
    records: readonly StoredPluginRecord[],
  ): Set<PluginContributionDriver> {
    this.reconcileReportsAgainstRecords(records);

    const byId = new Map(records.map(record => [record.id, record]));
    const dirtyDrivers = new Set<PluginContributionDriver>();
    for (const [pluginId, activeSha] of [...this.activeServerPlugins.entries()]) {
      const record = byId.get(pluginId);
      if (record === undefined || !record.enabled || record.sha256 !== activeSha) {
        this.deactivatePluginAcrossDrivers(pluginId, dirtyDrivers);
        this.webAssetCache.evictPlugin(pluginId);
      }
    }
    return dirtyDrivers;
  }

  private async inspectUsageBatch(
    manifests: ReadonlyMap<string, PluginManifest>,
    repo: Repo,
  ): Promise<Map<string, PluginUsageRef[]>> {
    const combined = new Map<string, PluginUsageRef[]>();
    for (const pluginId of manifests.keys()) {
      combined.set(pluginId, []);
    }
    if (manifests.size === 0 || this.drivers.length === 0) return combined;

    const perDriver = await Promise.all(
      this.drivers.map(driver => driver.inspectUsage(manifests, repo)),
    );
    for (const driverMap of perDriver) {
      for (const [pluginId, refs] of driverMap) {
        if (refs.length === 0) continue;
        let bucket = combined.get(pluginId);
        if (bucket === undefined) {
          bucket = [];
          combined.set(pluginId, bucket);
        }
        bucket.push(...refs);
      }
    }
    return combined;
  }

  private async inspectUsageSingle(
    manifest: PluginManifest,
    repo: Repo,
  ): Promise<readonly PluginUsageRef[]> {
    const batch = await this.inspectUsageBatch(new Map([[manifest.id, manifest]]), repo);
    return batch.get(manifest.id) ?? [];
  }

  private async assertUpdateAllowed(
    existing: StoredPluginRecord,
    nextManifest: PluginManifest | null,
    repo: Repo,
  ): Promise<readonly PluginUsageRef[] | null> {
    const parsedOld = parseStoredManifest(existing.manifestJson);
    if (parsedOld.manifest === null) return null;
    const oldUsage = await this.inspectUsageSingle(parsedOld.manifest, repo);
    if (nextManifest === null) {
      if (oldUsage.length > 0) {
        throw new PluginOperationError(
          409,
          `Plugin "${existing.id}" cannot be replaced with an unsupported manifest schema while in use by ${oldUsage.length} resource(s).`,
          { inUse: oldUsage },
        );
      }
      return oldUsage;
    }

    for (const driver of this.drivers) {
      const check = driver.validateUpdate(parsedOld.manifest, nextManifest, oldUsage);
      if (!check.ok) {
        throw new PluginOperationError(409, check.error, { inUse: check.inUse });
      }
    }
    return oldUsage;
  }

  private async persistArchiveAndRecord(
    existing: StoredPluginRecord | null,
    nextRecord: StoredPluginRecord,
    bytes: Uint8Array,
    repo: Repo,
    fileStore: FileStore,
  ): Promise<void> {
    const needPut = existing?.archiveKey !== nextRecord.archiveKey;
    if (needPut) {
      await fileStore.put(nextRecord.archiveKey, bytes);
    }

    try {
      if (existing === null) {
        const inserted = await repo.plugins.insert(nextRecord);
        if (!inserted) {
          if (needPut) await fileStore.deleteKeys([nextRecord.archiveKey]).catch(() => {});
          throw new PluginOperationError(409, `Plugin "${nextRecord.id}" is already installed.`);
        }
      } else {
        const updated = await repo.plugins.update(nextRecord);
        if (!updated) {
          if (needPut) await fileStore.deleteKeys([nextRecord.archiveKey]).catch(() => {});
          throw new PluginOperationError(404, `Plugin "${nextRecord.id}" not found.`);
        }
      }
    } catch (error) {
      if (!(error instanceof PluginOperationError) && needPut) {
        await fileStore.deleteKeys([nextRecord.archiveKey]).catch(() => {});
      }
      throw error;
    }
  }

  private buildTier2Report(
    meta: {
      readonly id: string;
      readonly name: string;
      readonly version: string;
      readonly sha256: string;
      readonly enabled: boolean;
      readonly createdAt: string;
      readonly updatedAt: string;
    },
    manifest: PluginManifest | null,
    diagnostics: readonly PluginDiagnosticItem[],
    inUse: readonly PluginUsageRef[],
  ): PluginRuntimeReport {
    if (!meta.enabled) {
      return buildReport(meta, {
        manifest,
        serverStatus: manifest !== null && manifest.server === undefined ? 'not-provided' : 'disabled',
        webStatus: manifest?.web !== undefined ? 'disabled' : 'not-provided',
        status: 'disabled',
        inUse,
        diagnostics,
      });
    }

    const serverStatus: PluginServerStatus = manifest !== null && manifest.server === undefined
      ? 'not-provided'
      : 'incompatible';
    const webStatus: PluginWebStatus = manifest?.web !== undefined
      ? 'incompatible'
      : 'not-provided';
    return buildReport(meta, {
      manifest,
      serverStatus,
      webStatus,
      status: 'incompatible',
      inUse,
      diagnostics,
    });
  }

  private async installOrUpdateTier2(
    bytes: Uint8Array,
    sha256: string,
    manifest: PluginManifest | null,
    identity: { readonly id: string; readonly name: string; readonly version: string },
    manifestJson: string,
    diagnostics: readonly PluginDiagnosticItem[],
    repo: Repo,
    fileStore: FileStore,
  ): Promise<InstallOrUpdatePluginResult> {
    const existing = await repo.plugins.getById(identity.id);
    let inUse: readonly PluginUsageRef[] = [];
    if (existing !== null) {
      const oldUsage = await this.assertUpdateAllowed(existing, manifest, repo);
      if (oldUsage !== null) inUse = oldUsage;
    } else if (manifest !== null) {
      inUse = await this.inspectUsageSingle(manifest, repo);
    }

    const now = new Date().toISOString();
    const archiveKey = archiveKeyFor(identity.id, sha256);
    const nextRecord: StoredPluginRecord = {
      id: identity.id,
      name: identity.name,
      version: identity.version,
      sha256,
      archiveKey,
      manifestJson,
      enabled: existing?.enabled ?? true,
      serverStatus: 'incompatible',
      serverDiagnosticsJson: JSON.stringify(diagnostics),
      serverCompatFingerprint: null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    await this.persistArchiveAndRecord(existing, nextRecord, bytes, repo, fileStore);

    const dirtyDrivers = new Set<PluginContributionDriver>();
    this.deactivatePluginAcrossDrivers(identity.id, dirtyDrivers);
    this.commitDrivers(dirtyDrivers);
    this.webAssetCache.evictPlugin(identity.id);

    if (existing !== null && existing.archiveKey !== archiveKey) {
      await fileStore.deleteKeys([existing.archiveKey]);
    }
    if (existing !== null && existing.sha256 !== sha256) {
      await requirePluginServerLoader().evictServerModule?.(existing.id, existing.sha256);
    }

    const report = this.buildTier2Report(nextRecord, manifest, diagnostics, inUse);
    this.reports.set(nextRecord.id, report);
    return { report, created: existing === null };
  }

  private async activateStoredRecordUnlocked(
    record: StoredPluginRecord,
    inUse: readonly PluginUsageRef[],
    repo: Repo,
    fileStore: FileStore,
    options: { readonly deferCommit: boolean; readonly mode?: 'preflight' | 'activate' },
  ): Promise<{
    readonly report: PluginRuntimeReport;
    readonly dirtyDrivers: ReadonlySet<PluginContributionDriver>;
  }> {
    const archiveBytes = await fileStore.get(record.archiveKey);
    const parsedStored = parseStoredManifest(record.manifestJson);
    const storedManifest = parsedStored.manifest;
    const dirtyDrivers = new Set<PluginContributionDriver>();

    if (archiveBytes === null) {
      this.deactivatePluginAcrossDrivers(record.id, dirtyDrivers);
      if (!options.deferCommit) this.commitDrivers(dirtyDrivers);
      const serverStatus: PluginServerStatus = storedManifest?.server === undefined && storedManifest !== null
        ? 'not-provided'
        : 'failed';
      const webStatus: PluginWebStatus = storedManifest?.web === undefined
        ? 'not-provided'
        : 'incompatible';
      const diagnostics: PluginDiagnosticItem[] = [
        ...parsedStored.diagnostics,
        {
          side: 'server',
          severity: 'error',
          code: 'LOAD_THROW',
          message: `Plugin archive "${record.archiveKey}" is missing from file store.`,
          detail: record.archiveKey,
        },
      ];
      const evaluation: StoredPluginServerEvaluation = {
        serverStatus: serverStatus === 'not-provided' ? 'not-provided' : 'failed',
        serverDiagnosticsJson: serializeDiagnosticsOrNull(diagnostics),
        serverCompatFingerprint: storedManifest !== null
          ? computeServerCompatFingerprint(storedManifest.hostCompat, this.hostCompatTable)
          : null,
      };
      if (!sameStoredServerEvaluation(record, evaluation)) {
        await repo.plugins.updateServerEvaluation(record.id, record.sha256, evaluation);
      }
      return {
        report: buildReport(record, {
          manifest: storedManifest,
          serverStatus,
          webStatus,
          inUse,
          diagnostics,
        }),
        dirtyDrivers,
      };
    }

    const unpacked = await unpackAndAuditPluginArchive(archiveBytes);
    if (!unpacked.ok) {
      this.deactivatePluginAcrossDrivers(record.id, dirtyDrivers);
      if (!options.deferCommit) this.commitDrivers(dirtyDrivers);
      const manifest = unpacked.manifest ?? storedManifest;
      const diagnostics: PluginDiagnosticItem[] = unpacked.diagnostics.length > 0
        ? [...unpacked.diagnostics]
        : [{
            side: 'server',
            severity: 'error',
            code: 'LOAD_THROW',
            message: unpacked.error,
          }];
      const evaluation: StoredPluginServerEvaluation = {
        serverStatus: 'incompatible',
        serverDiagnosticsJson: serializeDiagnosticsOrNull(diagnostics),
        serverCompatFingerprint: null,
      };
      if (!sameStoredServerEvaluation(record, evaluation)) {
        await repo.plugins.updateServerEvaluation(record.id, record.sha256, evaluation);
      }
      return {
        report: this.buildTier2Report(record, manifest, diagnostics, inUse),
        dirtyDrivers,
      };
    }

    if (unpacked.archive.manifest.web !== undefined) {
      this.webAssetCache.populate(record.id, record.sha256, unpacked.archive.manifest, unpacked.archive.entries);
    }

    const mode = options.mode ?? 'activate';
    const evaluated = await this.evaluateArchive(record, unpacked.archive, inUse, mode, {
      deferCommit: options.deferCommit,
    });
    if (!sameStoredServerEvaluation(record, evaluated.evaluation)) {
      await repo.plugins.updateServerEvaluation(record.id, record.sha256, evaluated.evaluation);
    }
    const report = mode === 'preflight' && evaluated.report.serverStatus === 'active'
      ? buildReport(record, {
          manifest: unpacked.archive.manifest,
          serverStatus: 'standby',
          webStatus: evaluated.report.webStatus,
          hasPartialErrors: evaluated.hasPartialErrors,
          inUse,
          diagnostics: evaluated.report.diagnostics,
        })
      : evaluated.report;
    return { report, dirtyDrivers: evaluated.dirtyDrivers };
  }

  private async evaluateServerSide(
    pluginId: string,
    archive: UnpackedPluginArchive,
    mode: 'preflight' | 'activate',
    options: { readonly deferCommit: boolean },
  ): Promise<ServerEvaluationOutcome> {
    const { manifest } = archive;
    const dirtyDrivers = new Set<PluginContributionDriver>();

    const deactivateIfLive = (): void => {
      if (mode !== 'activate') return;
      this.deactivatePluginAcrossDrivers(pluginId, dirtyDrivers);
      if (!options.deferCommit) this.commitDrivers(dirtyDrivers);
    };

    if (manifest.server === undefined) {
      deactivateIfLive();
      return {
        serverStatus: 'not-provided',
        persistedStatus: 'not-provided',
        hasPartialErrors: false,
        diagnostics: [],
        dirtyDrivers,
      };
    }

    const serverCompatDiags = evaluateHostCompatSide('server', manifest.hostCompat, this.hostCompatTable);
    if (serverCompatDiags.some(item => item.severity === 'error')) {
      deactivateIfLive();
      return {
        serverStatus: 'incompatible',
        persistedStatus: 'incompatible',
        hasPartialErrors: false,
        diagnostics: serverCompatDiags,
        dirtyDrivers,
      };
    }

    const loader = requirePluginServerLoader();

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
        persistedStatus: 'failed',
        hasPartialErrors: false,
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
        dirtyDrivers,
      };
    }

    const sessions: Array<{ readonly driver: PluginContributionDriver; readonly session: ContributionSetupSession }> = [];
    const ctx: Record<string, unknown> = { pluginId };
    for (const driver of this.drivers) {
      const session = driver.createSetupSession(pluginId, manifest);
      session.attachContext(ctx);
      sessions.push({ driver, session });
    }

    try {
      await loadedModule.setup(ctx as unknown as PluginBaseContext);
    } catch (error) {
      deactivateIfLive();
      const detail = errorMessage(error);
      return {
        serverStatus: 'failed',
        persistedStatus: 'failed',
        hasPartialErrors: false,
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
        dirtyDrivers,
      };
    }

    const driverDiagnostics: PluginDiagnosticItem[] = [];
    let anyDeclared = false;
    let anyActive = false;
    let anyErrors = false;

    for (const { driver, session } of sessions) {
      const summary = mode === 'activate' ? session.activate() : session.preflight();
      if (summary.hasDeclaredContributions) anyDeclared = true;
      if (summary.hasActiveContributions) anyActive = true;
      if (summary.hasErrors) anyErrors = true;
      if (summary.overlayChanged) dirtyDrivers.add(driver);
      driverDiagnostics.push(...summary.diagnostics);
    }

    if (mode === 'activate' && !options.deferCommit && dirtyDrivers.size > 0) {
      try {
        this.commitDrivers(dirtyDrivers);
      } catch (error) {
        const rollbackDirty = new Set<PluginContributionDriver>();
        this.deactivatePluginAcrossDrivers(pluginId, rollbackDirty);
        this.commitDrivers(rollbackDirty);
        const detail = errorMessage(error);
        return {
          serverStatus: 'failed',
          persistedStatus: 'failed',
          hasPartialErrors: true,
          diagnostics: [
            ...serverCompatDiags,
            ...driverDiagnostics,
            {
              side: 'server',
              severity: 'error',
              code: 'PIPELINE_COMPILE_FAILED',
              message: `Failed to commit gateway changes for plugin "${pluginId}": ${detail}`,
              detail,
            },
          ],
          dirtyDrivers: new Set(),
        };
      }
    }

    const failed = (anyDeclared && !anyActive) || (!anyDeclared && anyErrors);
    const serverStatus: StoredPluginServerStatus = failed ? 'failed' : 'active';
    if (mode === 'activate') {
      if (serverStatus === 'active') {
        this.touchActiveServerPlugin(pluginId, archive.sha256);
      } else {
        this.activeServerPlugins.delete(pluginId);
      }
    }

    return {
      serverStatus,
      persistedStatus: serverStatus,
      hasPartialErrors: serverStatus === 'active' && anyErrors,
      diagnostics: [...serverCompatDiags, ...driverDiagnostics],
      dirtyDrivers,
    };
  }

  private async evaluateArchive(
    record: StoredPluginRecord,
    archive: UnpackedPluginArchive,
    inUse: readonly PluginUsageRef[],
    mode: 'preflight' | 'activate',
    options: { readonly deferCommit?: boolean } = {},
  ): Promise<{
    readonly report: PluginRuntimeReport;
    readonly evaluation: StoredPluginServerEvaluation;
    readonly hasPartialErrors: boolean;
    readonly dirtyDrivers: ReadonlySet<PluginContributionDriver>;
  }> {
    const { manifest } = archive;
    const webEval = evaluateWebStatus(true, manifest, this.hostCompatTable);
    const serverEval = await this.evaluateServerSide(record.id, archive, mode, {
      deferCommit: options.deferCommit ?? false,
    });

    const report = buildReport(record, {
      manifest,
      serverStatus: serverEval.serverStatus,
      webStatus: webEval.status,
      hasPartialErrors: serverEval.hasPartialErrors,
      inUse,
      diagnostics: [...webEval.diagnostics, ...serverEval.diagnostics],
    });
    const evaluation = buildPersistedEvaluation(
      manifest,
      serverEval.persistedStatus,
      serverEval.diagnostics,
      this.hostCompatTable,
    );

    return {
      report,
      evaluation,
      hasPartialErrors: serverEval.hasPartialErrors,
      dirtyDrivers: serverEval.dirtyDrivers,
    };
  }

  private buildCrashFallbackReport(
    record: StoredPluginRecord,
    inUse: readonly PluginUsageRef[],
    error: unknown,
  ): PluginRuntimeReport {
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
      inUse,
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

  private async persistServerEvaluationBestEffort(
    repo: Repo,
    record: StoredPluginRecord,
    fallback: PluginRuntimeReport,
  ): Promise<void> {
    try {
      const serverDiagnostics = fallback.diagnostics.filter(item => item.side === 'server');
      const evaluation: StoredPluginServerEvaluation = {
        serverStatus: fallback.serverStatus === 'not-provided' ? 'not-provided' : 'failed',
        serverDiagnosticsJson: serializeDiagnosticsOrNull(serverDiagnostics),
        serverCompatFingerprint: fallback.manifest !== null
          ? computeServerCompatFingerprint(fallback.manifest.hostCompat, this.hostCompatTable)
          : null,
      };
      if (!sameStoredServerEvaluation(record, evaluation)) {
        await repo.plugins.updateServerEvaluation(record.id, record.sha256, evaluation);
      }
    } catch (persistError) {
      console.error(`[plugins] failed to persist crash evaluation for plugin "${record.id}":`, persistError);
    }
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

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
import {
  buildArchiveIncompatibleReport,
  buildLoadFailureReport,
  buildReport,
  buildStoredReport,
  evaluateWebStatus,
  parseStoredManifest,
  type ParsedStoredManifest,
  type ReportMetadata,
} from './report.ts';
import { getPluginServerLoader } from './server-loader.ts';
import { createSetupGatedPluginStorage } from './storage.ts';
import { PluginWebAssetCache } from './web-assets.ts';
import {
  collectDeclaredWebAssetPaths,
  computeServerCompatFingerprint,
  evaluateHostCompatSide,
  formatPluginArchiveFilename,
  hasDeclaredContribution,
  HOST_COMPAT_TABLE,
  isValidPluginArchivePath,
  PLUGIN_ARCHIVE_EXTENSION,
  type HostCompatTable,
  type HostImportFn,
  type PluginDiagnosticItem,
  type PluginLeaseRequirements,
  type PluginLocalizedText,
  type PluginManifest,
  type PluginRuntimeReport,
  type PluginServerContext,
  type PluginUsageRef,
  type PluginWebRuntimeEntry,
  type PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import type {
  Repo,
  StoredPluginEvaluation,
  StoredPluginRecord,
  StoredPluginServerStatus,
} from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';

export type PluginOperationErrorCode = 'invalid-archive' | 'not-found' | 'conflict';

export class PluginOperationError extends Error {
  readonly code: PluginOperationErrorCode;
  readonly inUse?: readonly PluginUsageRef[];
  readonly diagnostics?: readonly PluginDiagnosticItem[];

  constructor(
    code: PluginOperationErrorCode,
    message: string,
    options?: {
      readonly inUse?: readonly PluginUsageRef[];
      readonly diagnostics?: readonly PluginDiagnosticItem[];
    },
  ) {
    super(message);
    this.name = 'PluginOperationError';
    this.code = code;
    if (options?.inUse !== undefined) this.inUse = options.inUse;
    if (options?.diagnostics !== undefined) this.diagnostics = options.diagnostics;
  }
}

export type PluginActivationMode = 'eager' | 'lazy';

export interface PluginManagerOptions {
  readonly hostImport: HostImportFn;
  readonly hostCompatTable?: HostCompatTable;
  readonly activationMode?: PluginActivationMode;
  readonly maxActiveServerPlugins?: number;
  readonly maxCachedWebAssetPlugins?: number;
}

export interface InstallOrUpdatePluginResult {
  readonly report: PluginRuntimeReport;
  readonly created: boolean;
}

export interface PluginContributionSummary {
  readonly id: string;
  readonly name: PluginLocalizedText;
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

interface DriverSetupSession {
  readonly driver: PluginContributionDriver;
  readonly session: ContributionSetupSession;
}

type PreparedServerSetup =
  | {
    readonly ok: false;
    readonly serverStatus: StoredPluginServerStatus;
    readonly diagnostics: readonly PluginDiagnosticItem[];
  }
  | {
    readonly ok: true;
    readonly serverCompatDiags: readonly PluginDiagnosticItem[];
    readonly sessions: readonly DriverSetupSession[];
    readonly activateStorage: () => void;
  };

interface ServerEvaluationOutcome {
  readonly serverStatus: StoredPluginServerStatus;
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

const buildArchiveIncompatibleEvaluation = (
  archiveDiagnostics: readonly PluginDiagnosticItem[],
): StoredPluginEvaluation => ({
  archiveIncompatible: true,
  archiveDiagnosticsJson: serializeDiagnosticsOrNull(archiveDiagnostics),
  serverStatus: null,
  serverDiagnosticsJson: null,
  serverCompatFingerprint: null,
});

const buildPersistedEvaluation = (
  manifest: PluginManifest | null,
  serverStatus: StoredPluginServerStatus,
  serverDiagnostics: readonly PluginDiagnosticItem[],
  hostCompatTable: HostCompatTable,
): StoredPluginEvaluation => ({
  archiveIncompatible: false,
  archiveDiagnosticsJson: null,
  serverStatus,
  serverDiagnosticsJson: serializeDiagnosticsOrNull(serverDiagnostics),
  serverCompatFingerprint: manifest !== null
    ? computeServerCompatFingerprint(manifest, hostCompatTable)
    : null,
});

const sameStoredEvaluation = (
  left: StoredPluginEvaluation,
  right: StoredPluginEvaluation,
): boolean =>
  left.archiveIncompatible === right.archiveIncompatible
  && left.archiveDiagnosticsJson === right.archiveDiagnosticsJson
  && left.serverStatus === right.serverStatus
  && left.serverDiagnosticsJson === right.serverDiagnosticsJson
  && left.serverCompatFingerprint === right.serverCompatFingerprint;

const toStandbyReport = (
  meta: ReportMetadata,
  report: PluginRuntimeReport,
  hasPartialErrors: boolean,
): PluginRuntimeReport => {
  if (report.serverStatus !== 'active') return report;
  return buildReport(meta, {
    manifest: report.manifest,
    serverStatus: 'standby',
    webStatus: report.webStatus,
    hasPartialErrors,
    inUse: report.inUse,
    diagnostics: report.diagnostics,
  });
};

export class PluginManager {
  private readonly drivers: readonly PluginContributionDriver[];
  private readonly hostImport: HostImportFn;
  private readonly hostCompatTable: HostCompatTable;
  private readonly activationMode: PluginActivationMode;
  private readonly maxActiveServerPlugins: number;
  private readonly webAssetCache: PluginWebAssetCache;
  private readonly reports = new Map<string, PluginRuntimeReport>();
  private readonly parsedManifests = new Map<string, { readonly sha256: string; readonly parsed: ParsedStoredManifest }>();
  // Insertion order reflects recency for LRU server plugin eviction.
  private readonly activeServerPlugins = new Map<string, string>();
  private readonly activeLeases = new Map<string, number>();
  private syncChain: Promise<unknown> = Promise.resolve();

  constructor(
    drivers: readonly PluginContributionDriver[],
    options: PluginManagerOptions,
  ) {
    this.drivers = [...drivers];
    this.hostImport = options.hostImport;
    this.hostCompatTable = options.hostCompatTable ?? HOST_COMPAT_TABLE;
    this.activationMode = options.activationMode ?? 'eager';
    this.maxActiveServerPlugins = options.maxActiveServerPlugins ?? Number.POSITIVE_INFINITY;
    this.webAssetCache = new PluginWebAssetCache(options.maxCachedWebAssetPlugins);
  }

  async loadAllEnabled(
    repo: Repo,
    fileStore: FileStore,
  ): Promise<readonly PluginRuntimeReport[]> {
    return await this.enqueueSync(async () => {
      const records = await repo.plugins.list();
      const dirtyDrivers = this.reconcileRuntimeAgainstRecords(records);

      const manifestsById = new Map<string, PluginManifest>();
      const parsedById = new Map<string, ParsedStoredManifest>();
      for (const record of records) {
        const parsed = this.getParsedStoredManifest(record);
        parsedById.set(record.id, parsed);
        if (parsed.manifest !== null) manifestsById.set(record.id, parsed.manifest);
      }
      const usageByPluginId = await this.inspectUsageBatch(manifestsById, repo);

      const results: PluginRuntimeReport[] = [];
      const activatedByDriver = new Map<PluginContributionDriver, string[]>();
      const pendingStorageActivations = new Map<string, () => void>();

      for (const record of records) {
        const inUse = usageByPluginId.get(record.id) ?? [];
        const parsed = parsedById.get(record.id)!;
        if (!record.enabled) {
          this.deactivatePluginAcrossDrivers(record.id, dirtyDrivers);
          this.webAssetCache.evictPlugin(record.id);
          const report = buildStoredReport(record, this.hostCompatTable, inUse, parsed);
          this.reports.set(record.id, report);
          results.push(report);
          continue;
        }

        if (this.activationMode === 'lazy') {
          const report = buildStoredReport(record, this.hostCompatTable, inUse, parsed);
          this.reports.set(record.id, report);
          results.push(report);
          continue;
        }

        const activated = await this.activateStoredRecord(record, inUse, repo, fileStore, {
          deferCommit: true,
        });
        if (activated.activateStorage !== null) {
          pendingStorageActivations.set(record.id, activated.activateStorage);
        }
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
      }

      await this.commitBatchedDrivers(dirtyDrivers, activatedByDriver, results, repo);
      for (const [pluginId, activateStorage] of pendingStorageActivations) {
        if (this.activeServerPlugins.has(pluginId)) {
          activateStorage();
        }
      }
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
        if (unpacked.kind === 'rejected') {
          throw new PluginOperationError('invalid-archive', unpacked.error, { diagnostics: unpacked.diagnostics });
        }

        const { identity, manifest } = unpacked;
        const existing = await repo.plugins.getById(identity.id);
        const inUse = await this.resolveUsageForCandidate(existing, manifest, repo);

        return buildArchiveIncompatibleReport({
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
      const existing = await repo.plugins.getById(manifest.id);
      const inUse = await this.resolveUsageForCandidate(existing, manifest, repo);

      return (await this.preflightArchive({
        ...archive.identity,
        sha256: archive.sha256,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      }, archive, inUse)).report;
    });
  }

  async installOrUpdate(
    bytes: Uint8Array,
    repo: Repo,
    fileStore: FileStore,
  ): Promise<InstallOrUpdatePluginResult> {
    return await this.enqueueSync(async () => {
      const loader = getPluginServerLoader();

      const unpacked = await unpackAndAuditPluginArchive(bytes);
      if (!unpacked.ok && unpacked.kind === 'rejected') {
        throw new PluginOperationError('invalid-archive', unpacked.error, { diagnostics: unpacked.diagnostics });
      }

      const identity = unpacked.ok ? unpacked.archive.identity : unpacked.identity;
      const sha256 = unpacked.ok ? unpacked.archive.sha256 : unpacked.sha256;
      const manifest = unpacked.ok ? unpacked.archive.manifest : unpacked.manifest;
      const manifestJson = unpacked.ok ? JSON.stringify(unpacked.archive.manifest) : unpacked.manifestJson;

      const existing = await repo.plugins.getById(identity.id);
      const existingUsage = existing !== null
        ? await this.assertUpdateAllowed(existing, manifest, repo)
        : null;

      const now = new Date().toISOString();
      const archiveKey = archiveKeyFor(identity.id, sha256);
      const initialEvaluation: StoredPluginEvaluation = unpacked.ok
        ? {
            archiveIncompatible: false,
            archiveDiagnosticsJson: null,
            serverStatus: null,
            serverDiagnosticsJson: null,
            serverCompatFingerprint: null,
          }
        : buildArchiveIncompatibleEvaluation(unpacked.diagnostics);
      const nextRecord: StoredPluginRecord = {
        id: identity.id,
        name: identity.name,
        version: identity.version,
        sha256,
        archiveKey,
        manifestJson,
        enabled: existing?.enabled ?? true,
        ...initialEvaluation,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };

      await this.persistArchiveAndRecord(existing, nextRecord, bytes, repo, fileStore);
      if (existing !== null && unpacked.ok) {
        for (const driver of this.drivers) {
          await driver.onPluginUpdated?.(nextRecord.id, unpacked.archive.manifest, repo);
        }
      }

      let report: PluginRuntimeReport;
      if (!unpacked.ok) {
        const dirtyDrivers = new Set<PluginContributionDriver>();
        this.deactivatePluginAcrossDrivers(identity.id, dirtyDrivers);
        this.commitDrivers(dirtyDrivers);
        this.webAssetCache.evictPlugin(identity.id);
        const inUse = existingUsage ?? (manifest !== null ? await this.inspectUsageSingle(manifest, repo) : []);
        report = buildArchiveIncompatibleReport(nextRecord, manifest, unpacked.diagnostics, inUse);
      } else {
        const { archive } = unpacked;
        if (existing !== null && existing.sha256 !== sha256) {
          this.webAssetCache.delete(existing.id, existing.sha256);
        }
        if (archive.manifest.web !== undefined) {
          this.webAssetCache.populate(nextRecord.id, nextRecord.sha256, archive.manifest, archive.entries);
        }

        const inUse = await this.inspectUsageSingle(archive.manifest, repo);
        if (!nextRecord.enabled) {
          const dirtyDrivers = new Set<PluginContributionDriver>();
          this.deactivatePluginAcrossDrivers(nextRecord.id, dirtyDrivers);
          this.commitDrivers(dirtyDrivers);
          report = buildStoredReport(nextRecord, this.hostCompatTable, inUse, {
            manifest: archive.manifest,
            diagnostics: [],
          });
        } else if (this.activationMode === 'lazy') {
          const dirtyDrivers = new Set<PluginContributionDriver>();
          this.deactivatePluginAcrossDrivers(nextRecord.id, dirtyDrivers);
          this.commitDrivers(dirtyDrivers);

          const evaluated = await this.preflightArchive(nextRecord, archive, inUse);
          await repo.plugins.updateEvaluation(nextRecord.id, nextRecord.sha256, evaluated.evaluation);
          report = toStandbyReport(nextRecord, evaluated.report, evaluated.hasPartialErrors);
        } else {
          const evaluated = await this.activateArchive(nextRecord, archive, inUse, false);
          await repo.plugins.updateEvaluation(nextRecord.id, nextRecord.sha256, evaluated.evaluation);
          const evictedDrivers = this.evictUnleasedServerPluginsIfNeeded(new Set([nextRecord.id]));
          this.commitDrivers(evictedDrivers);
          report = evaluated.report;
        }
      }

      if (existing !== null && existing.sha256 !== sha256) {
        this.parsedManifests.delete(existing.id);
      }
      this.reports.set(nextRecord.id, report);

      if (existing !== null && existing.archiveKey !== archiveKey) {
        await fileStore.deleteKeys([existing.archiveKey]);
      }
      if (existing !== null && existing.sha256 !== sha256) {
        await loader.evictServerModule(existing.id, existing.sha256);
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
        throw new PluginOperationError('not-found', `Plugin "${pluginId}" not found.`);
      }

      const now = new Date().toISOString();
      const updatedInDb = await repo.plugins.setEnabled(pluginId, enabled, now);
      if (!updatedInDb) {
        throw new PluginOperationError('not-found', `Plugin "${pluginId}" not found.`);
      }

      const updated: StoredPluginRecord = { ...existing, enabled, updatedAt: now };
      const parsed = this.getParsedStoredManifest(updated);
      const inUse = parsed.manifest !== null
        ? await this.inspectUsageSingle(parsed.manifest, repo)
        : [];

      if (!enabled) {
        const dirtyDrivers = new Set<PluginContributionDriver>();
        this.deactivatePluginAcrossDrivers(pluginId, dirtyDrivers);
        this.commitDrivers(dirtyDrivers);
        this.webAssetCache.evictPlugin(pluginId);

        const report = buildStoredReport(updated, this.hostCompatTable, inUse, parsed);
        this.reports.set(pluginId, report);
        return report;
      }

      if (this.activationMode === 'lazy') {
        const dirtyDrivers = new Set<PluginContributionDriver>();
        this.deactivatePluginAcrossDrivers(pluginId, dirtyDrivers);
        this.commitDrivers(dirtyDrivers);
        const evaluated = await this.activateStoredRecord(updated, inUse, repo, fileStore, {
          deferCommit: false,
          mode: 'preflight',
        });
        this.reports.set(pluginId, evaluated.report);
        return evaluated.report;
      }

      const activated = await this.activateStoredRecord(updated, inUse, repo, fileStore, {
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
        throw new PluginOperationError('not-found', `Plugin "${pluginId}" not found.`);
      }

      const parsed = this.getParsedStoredManifest(existing);
      if (parsed.manifest !== null) {
        const inUse = await this.inspectUsageSingle(parsed.manifest, repo);
        if (inUse.length > 0) {
          throw new PluginOperationError(
            'conflict',
            `Plugin "${pluginId}" cannot be uninstalled while in use by ${inUse.length} resource(s).`,
            { inUse },
          );
        }
      }

      const loader = getPluginServerLoader();

      const deleted = await repo.plugins.deleteById(pluginId);
      if (!deleted) {
        throw new PluginOperationError('not-found', `Plugin "${pluginId}" not found.`);
      }

      const dirtyDrivers = new Set<PluginContributionDriver>();
      this.deactivatePluginAcrossDrivers(pluginId, dirtyDrivers);
      this.commitDrivers(dirtyDrivers);

      this.reports.delete(pluginId);
      this.parsedManifests.delete(pluginId);
      this.webAssetCache.evictPlugin(pluginId);
      await loader.evictServerModule(existing.id, existing.sha256);
      for (const driver of this.drivers) {
        await driver.onPluginUninstalled?.(pluginId, repo);
      }
      const storageKeys = await repo.pluginStorage.deleteAllForPlugin(pluginId);
      await fileStore.deleteKeys([existing.archiveKey, ...storageKeys]);
    });
  }

  async listReports(repo: Repo): Promise<PluginRuntimeReport[]> {
    const records = await repo.plugins.list();
    this.reconcileStoredCachesAgainstRecords(records);

    const manifestsById = new Map<string, PluginManifest>();
    const parsedById = new Map<string, ParsedStoredManifest>();
    for (const record of records) {
      const parsed = this.getParsedStoredManifest(record);
      parsedById.set(record.id, parsed);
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

      reports.push(buildStoredReport(record, this.hostCompatTable, inUse, parsedById.get(record.id)!));
    }
    return reports;
  }

  async getWebRuntimeResponse(
    repo: Pick<Repo, 'plugins'>,
    buildAssetUrl: PluginWebAssetUrlBuilder,
  ): Promise<PluginWebRuntimeResponse> {
    const records = await repo.plugins.list();
    this.reconcileStoredCachesAgainstRecords(records);

    const plugins: PluginWebRuntimeEntry[] = [];
    for (const record of records) {
      if (!record.enabled) continue;

      const cached = this.reports.get(record.id);
      const report = cached !== undefined && cached.sha256 === record.sha256 && cached.enabled === record.enabled
        ? cached
        : buildStoredReport(record, this.hostCompatTable, [], this.getParsedStoredManifest(record));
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

  // Resolves enabled, server-compatible plugins declaring `contributionType`
  // from cached or stored reports without activating standby plugins, while
  // enforcing live manifest-schema, host-compatibility, and server-failure
  // filtering.
  async listServerPluginsWithContribution(
    repo: Pick<Repo, 'plugins'>,
    contributionType: string,
  ): Promise<readonly PluginContributionSummary[]> {
    const records = await repo.plugins.list();
    this.reconcileStoredCachesAgainstRecords(records);

    const plugins: PluginContributionSummary[] = [];
    for (const record of records) {
      if (!record.enabled) continue;
      const cached = this.reports.get(record.id);
      const report = cached !== undefined && cached.sha256 === record.sha256 && cached.enabled === record.enabled
        ? cached
        : buildStoredReport(record, this.hostCompatTable, [], this.getParsedStoredManifest(record));
      const { manifest } = report;
      if (
        manifest?.server === undefined
        || report.serverStatus === 'incompatible'
        || report.serverStatus === 'failed'
        || !hasDeclaredContribution(manifest.contributions, contributionType)
      ) {
        continue;
      }
      plugins.push({
        id: report.id,
        name: manifest.name,
      });
    }
    return plugins;
  }

  async getEnabledManifest(
    pluginId: string,
    repo: Pick<Repo, 'plugins'>,
  ): Promise<PluginManifest | null> {
    const record = await repo.plugins.getById(pluginId);
    if (record === null || !record.enabled || record.archiveIncompatible) return null;
    return this.getParsedStoredManifest(record).manifest;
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

    return {
      bytes,
      filename: formatPluginArchiveFilename(record.id, record.version),
    };
  }

  async readWebAsset(
    pluginId: string,
    sha256: string,
    assetPath: string,
    repo: Pick<Repo, 'plugins'>,
    fileStore: FileStore,
  ): Promise<Uint8Array | null> {
    if (!isValidPluginArchivePath(assetPath)) return null;

    const record = await repo.plugins.getById(pluginId);
    if (record === null || !record.enabled || record.sha256 !== sha256) return null;
    if (record.archiveIncompatible) return null;

    const parsed = this.getParsedStoredManifest(record);
    if (parsed.manifest === null) return null;

    const webEval = evaluateWebStatus(true, parsed.manifest, this.hostCompatTable);
    if (webEval.status === 'incompatible' || webEval.status === 'not-provided') {
      return null;
    }

    const allowedPaths = collectDeclaredWebAssetPaths(parsed.manifest);
    if (!allowedPaths.includes(assetPath)) return null;

    const cached = this.webAssetCache.get(pluginId, sha256, assetPath);
    if (cached !== null) return cached;

    const archiveBytes = await fileStore.get(record.archiveKey);
    if (archiveBytes === null) return null;
    const unpacked = unpackPluginArchiveEntries(archiveBytes);
    if (!unpacked.ok) {
      throw new Error(`Stored plugin "${pluginId}" archive "${record.archiveKey}" is corrupt: ${unpacked.error}`);
    }

    const assets = this.webAssetCache.populate(pluginId, sha256, parsed.manifest, unpacked.entries);
    return assets.get(assetPath)!;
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
    requirements: PluginLeaseRequirements | undefined,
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
        const parsed = this.getParsedStoredManifest(record);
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
      const pendingStorageActivations: Array<() => void> = [];
      for (const pluginId of matchedIds) {
        const record = candidateRecords.get(pluginId);
        if (record === undefined) continue;
        if (this.activeServerPlugins.get(pluginId) === record.sha256) {
          this.touchActiveServerPlugin(pluginId, record.sha256);
          continue;
        }
        const activated = await this.activateStoredRecord(record, [], repo, fileStore, {
          deferCommit: true,
        });
        if (activated.activateStorage !== null) {
          pendingStorageActivations.push(activated.activateStorage);
        }
        for (const driver of activated.dirtyDrivers) dirtyDrivers.add(driver);
        this.reports.set(record.id, activated.report);
      }

      const activeMatchedIds = matchedIds.filter(id => this.activeServerPlugins.has(id));
      for (const evictedDriver of this.evictUnleasedServerPluginsIfNeeded(new Set(activeMatchedIds))) {
        dirtyDrivers.add(evictedDriver);
      }
      if (dirtyDrivers.size > 0) {
        this.commitDrivers(dirtyDrivers);
      }
      for (const activateStorage of pendingStorageActivations) {
        activateStorage();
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
    this.parsedManifests.clear();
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

  private async commitBatchedDrivers(
    dirtyDrivers: ReadonlySet<PluginContributionDriver>,
    activatedByDriver: ReadonlyMap<PluginContributionDriver, readonly string[]>,
    results: PluginRuntimeReport[],
    repo: Repo,
  ): Promise<void> {
    for (const driver of dirtyDrivers) {
      try {
        driver.commitChanges();
      } catch (error) {
        const affected = activatedByDriver.get(driver);
        if (affected === undefined || affected.length === 0) {
          throw error;
        }
        console.error(`[plugins] driver "${driver.type}" commitChanges() failed during boot:`, error);
        const detail = errorMessage(error);
        const affectedIds = new Set(affected);
        const rolledBack: PluginRuntimeReport[] = [];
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
                  code: 'CONTRIBUTION_ACTIVATION_FAILED',
                  message: `Failed to commit driver "${driver.type}" for plugin "${pluginId}": ${detail}`,
                  detail,
                },
              ],
            });
            results[idx] = next;
            this.reports.set(pluginId, next);
            rolledBack.push(next);
          }
        }
        driver.commitChanges();
        for (const next of rolledBack) {
          const serverDiagnostics = next.diagnostics.filter(item => item.side === 'server');
          const evaluation = buildPersistedEvaluation(
            next.manifest,
            'failed',
            serverDiagnostics,
            this.hostCompatTable,
          );
          await repo.plugins.updateEvaluation(next.id, next.sha256, evaluation);
        }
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

  private getParsedStoredManifest(
    record: Pick<StoredPluginRecord, 'id' | 'sha256' | 'manifestJson'>,
  ): ParsedStoredManifest {
    const cached = this.parsedManifests.get(record.id);
    if (cached !== undefined && cached.sha256 === record.sha256) return cached.parsed;
    const parsed = parseStoredManifest(record.manifestJson);
    this.parsedManifests.set(record.id, { sha256: record.sha256, parsed });
    return parsed;
  }

  private reconcileStoredCachesAgainstRecords(records: readonly StoredPluginRecord[]): void {
    const byId = new Map(records.map(record => [record.id, record]));
    for (const [pluginId, cached] of [...this.reports.entries()]) {
      const record = byId.get(pluginId);
      if (record === undefined || record.sha256 !== cached.sha256 || record.enabled !== cached.enabled) {
        this.reports.delete(pluginId);
      }
    }
    for (const [pluginId, cached] of [...this.parsedManifests.entries()]) {
      const record = byId.get(pluginId);
      if (record === undefined || record.sha256 !== cached.sha256) {
        this.parsedManifests.delete(pluginId);
      }
    }
  }

  private reconcileRuntimeAgainstRecords(
    records: readonly StoredPluginRecord[],
  ): Set<PluginContributionDriver> {
    this.reconcileStoredCachesAgainstRecords(records);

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
        combined.get(pluginId)!.push(...refs);
      }
    }
    return combined;
  }

  private async inspectUsageSingle(
    manifest: PluginManifest,
    repo: Repo,
  ): Promise<readonly PluginUsageRef[]> {
    const batch = await this.inspectUsageBatch(new Map([[manifest.id, manifest]]), repo);
    return batch.get(manifest.id)!;
  }

  private async resolveUsageForCandidate(
    existing: StoredPluginRecord | null,
    nextManifest: PluginManifest | null,
    repo: Repo,
  ): Promise<readonly PluginUsageRef[]> {
    if (existing !== null) {
      const oldUsage = await this.assertUpdateAllowed(existing, nextManifest, repo);
      if (oldUsage !== null) return oldUsage;
    }
    return nextManifest !== null ? await this.inspectUsageSingle(nextManifest, repo) : [];
  }

  private async assertUpdateAllowed(
    existing: StoredPluginRecord,
    nextManifest: PluginManifest | null,
    repo: Repo,
  ): Promise<readonly PluginUsageRef[] | null> {
    const parsedOld = this.getParsedStoredManifest(existing);
    if (parsedOld.manifest === null) return null;
    const oldUsage = await this.inspectUsageSingle(parsedOld.manifest, repo);
    if (nextManifest === null) {
      if (oldUsage.length > 0) {
        throw new PluginOperationError(
          'conflict',
          `Plugin "${existing.id}" cannot be replaced with an unsupported manifest schema while in use by ${oldUsage.length} resource(s).`,
          { inUse: oldUsage },
        );
      }
      return oldUsage;
    }

    for (const driver of this.drivers) {
      const check = driver.validateUpdate(nextManifest, oldUsage);
      if (!check.ok) {
        throw new PluginOperationError('conflict', check.error, { inUse: check.inUse });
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
          throw new PluginOperationError('conflict', `Plugin "${nextRecord.id}" is already installed.`);
        }
      } else {
        const updated = await repo.plugins.update(nextRecord);
        if (!updated) {
          throw new PluginOperationError('not-found', `Plugin "${nextRecord.id}" not found.`);
        }
      }
    } catch (error) {
      if (needPut) {
        try {
          const current = await repo.plugins.getById(nextRecord.id);
          if (current?.archiveKey !== nextRecord.archiveKey) {
            await fileStore.deleteKeys([nextRecord.archiveKey]);
          }
        } catch (cleanupError) {
          console.error(
            `[plugins] failed to clean up uncommitted archive "${nextRecord.archiveKey}":`,
            cleanupError,
          );
        }
      }
      throw error;
    }
  }

  private async activateStoredRecord(
    record: StoredPluginRecord,
    inUse: readonly PluginUsageRef[],
    repo: Repo,
    fileStore: FileStore,
    options: { readonly deferCommit: boolean; readonly mode?: 'preflight' | 'activate' },
  ): Promise<{
    readonly report: PluginRuntimeReport;
    readonly dirtyDrivers: ReadonlySet<PluginContributionDriver>;
    readonly activateStorage: (() => void) | null;
  }> {
    const archiveBytes = await fileStore.get(record.archiveKey);
    const parsedStored = this.getParsedStoredManifest(record);
    const storedManifest = parsedStored.manifest;
    const dirtyDrivers = new Set<PluginContributionDriver>();

    if (archiveBytes === null) {
      this.deactivatePluginAcrossDrivers(record.id, dirtyDrivers);
      if (!options.deferCommit) this.commitDrivers(dirtyDrivers);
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
      const report = buildLoadFailureReport(record, storedManifest, diagnostics, inUse);
      const evaluation = buildPersistedEvaluation(
        storedManifest,
        report.serverStatus === 'not-provided' ? 'not-provided' : 'failed',
        diagnostics,
        this.hostCompatTable,
      );
      if (!sameStoredEvaluation(record, evaluation)) {
        await repo.plugins.updateEvaluation(record.id, record.sha256, evaluation);
      }
      return { report, dirtyDrivers, activateStorage: null };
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
      const evaluation = buildArchiveIncompatibleEvaluation(diagnostics);
      if (!sameStoredEvaluation(record, evaluation)) {
        await repo.plugins.updateEvaluation(record.id, record.sha256, evaluation);
      }
      return {
        report: buildArchiveIncompatibleReport(record, manifest, diagnostics, inUse),
        dirtyDrivers,
        activateStorage: null,
      };
    }

    if (unpacked.archive.manifest.web !== undefined) {
      this.webAssetCache.populate(record.id, record.sha256, unpacked.archive.manifest, unpacked.archive.entries);
    }

    const mode = options.mode ?? 'activate';
    if (mode === 'preflight') {
      const evaluated = await this.preflightArchive(record, unpacked.archive, inUse);
      if (!sameStoredEvaluation(record, evaluated.evaluation)) {
        await repo.plugins.updateEvaluation(record.id, record.sha256, evaluated.evaluation);
      }
      return {
        report: toStandbyReport(record, evaluated.report, evaluated.hasPartialErrors),
        dirtyDrivers,
        activateStorage: null,
      };
    }

    const evaluated = await this.activateArchive(record, unpacked.archive, inUse, options.deferCommit);
    if (!sameStoredEvaluation(record, evaluated.evaluation)) {
      await repo.plugins.updateEvaluation(record.id, record.sha256, evaluated.evaluation);
    }
    return {
      report: evaluated.report,
      dirtyDrivers: evaluated.dirtyDrivers,
      activateStorage: evaluated.activateStorage,
    };
  }

  private async prepareServerSetupSessions(
    pluginId: string,
    archive: UnpackedPluginArchive,
  ): Promise<PreparedServerSetup> {
    if (archive.serverSource === undefined) {
      return { ok: false, serverStatus: 'not-provided', diagnostics: [] };
    }

    const { manifest } = archive;
    const serverCompatDiags = evaluateHostCompatSide('server', manifest, this.hostCompatTable);
    if (serverCompatDiags.some(item => item.severity === 'error')) {
      return { ok: false, serverStatus: 'incompatible', diagnostics: serverCompatDiags };
    }

    const loader = getPluginServerLoader();

    let loadedModule;
    try {
      loadedModule = await loader.loadServerModule({
        pluginId,
        sha256: archive.sha256,
        source: archive.serverSource,
        hostImport: this.hostImport,
      });
    } catch (error) {
      const detail = errorMessage(error);
      return {
        ok: false,
        serverStatus: 'failed',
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

    const gated = createSetupGatedPluginStorage(pluginId);
    const sessions: DriverSetupSession[] = [];
    const ctx: PluginServerContext & Record<string, unknown> = {
      pluginId,
      kv: gated.storage.kv,
      files: gated.storage.files,
    };
    for (const driver of this.drivers) {
      const session = driver.createSetupSession(pluginId, manifest);
      session.attachContext(ctx);
      sessions.push({ driver, session });
    }

    try {
      await loadedModule.setup(ctx);
    } catch (error) {
      const detail = errorMessage(error);
      return {
        ok: false,
        serverStatus: 'failed',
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

    return { ok: true, serverCompatDiags, sessions, activateStorage: gated.activate };
  }

  private summarizeSessions(
    sessions: readonly DriverSetupSession[],
    serverCompatDiags: readonly PluginDiagnosticItem[],
    apply: boolean,
  ): ServerEvaluationOutcome {
    const dirtyDrivers = new Set<PluginContributionDriver>();
    const driverDiagnostics: PluginDiagnosticItem[] = [];
    let anyDeclared = false;
    let anyActive = false;
    let anyErrors = false;

    for (const { driver, session } of sessions) {
      const summary = apply ? session.activate() : session.preflight();
      if (summary.hasDeclaredContributions) anyDeclared = true;
      if (summary.hasActiveContributions) anyActive = true;
      if (summary.hasErrors) anyErrors = true;
      if (summary.overlayChanged) dirtyDrivers.add(driver);
      driverDiagnostics.push(...summary.diagnostics);
    }

    const failed = (anyDeclared && !anyActive) || (!anyDeclared && anyErrors);
    const serverStatus: StoredPluginServerStatus = failed ? 'failed' : 'active';

    return {
      serverStatus,
      hasPartialErrors: serverStatus === 'active' && anyErrors,
      diagnostics: [...serverCompatDiags, ...driverDiagnostics],
      dirtyDrivers,
    };
  }

  private async preflightArchive(
    meta: ReportMetadata,
    archive: UnpackedPluginArchive,
    inUse: readonly PluginUsageRef[],
  ): Promise<{
    readonly report: PluginRuntimeReport;
    readonly evaluation: StoredPluginEvaluation;
    readonly hasPartialErrors: boolean;
  }> {
    const { manifest } = archive;
    const webEval = evaluateWebStatus(true, manifest, this.hostCompatTable);
    const prepared = await this.prepareServerSetupSessions(meta.id, archive);

    let serverStatus: StoredPluginServerStatus;
    let hasPartialErrors = false;
    let serverDiagnostics: readonly PluginDiagnosticItem[];
    if (!prepared.ok) {
      serverStatus = prepared.serverStatus;
      serverDiagnostics = prepared.diagnostics;
    } else {
      const outcome = this.summarizeSessions(prepared.sessions, prepared.serverCompatDiags, false);
      serverStatus = outcome.serverStatus;
      hasPartialErrors = outcome.hasPartialErrors;
      serverDiagnostics = outcome.diagnostics;
    }

    const report = buildReport(meta, {
      manifest,
      serverStatus,
      webStatus: webEval.status,
      hasPartialErrors,
      inUse,
      diagnostics: [...webEval.diagnostics, ...serverDiagnostics],
    });
    const evaluation = buildPersistedEvaluation(
      manifest,
      serverStatus,
      serverDiagnostics,
      this.hostCompatTable,
    );
    return { report, evaluation, hasPartialErrors };
  }

  private async activateArchive(
    record: StoredPluginRecord,
    archive: UnpackedPluginArchive,
    inUse: readonly PluginUsageRef[],
    deferCommit: boolean,
  ): Promise<{
    readonly report: PluginRuntimeReport;
    readonly evaluation: StoredPluginEvaluation;
    readonly dirtyDrivers: ReadonlySet<PluginContributionDriver>;
    readonly activateStorage: (() => void) | null;
  }> {
    const { manifest } = archive;
    const webEval = evaluateWebStatus(true, manifest, this.hostCompatTable);
    const prepared = await this.prepareServerSetupSessions(record.id, archive);

    let outcome: ServerEvaluationOutcome;
    let activateStorage: (() => void) | null = null;
    if (!prepared.ok) {
      const dirtyDrivers = new Set<PluginContributionDriver>();
      this.deactivatePluginAcrossDrivers(record.id, dirtyDrivers);
      if (!deferCommit) this.commitDrivers(dirtyDrivers);
      outcome = {
        serverStatus: prepared.serverStatus,
        hasPartialErrors: false,
        diagnostics: prepared.diagnostics,
        dirtyDrivers,
      };
    } else {
      outcome = this.summarizeSessions(prepared.sessions, prepared.serverCompatDiags, true);
      if (outcome.serverStatus === 'active') {
        this.touchActiveServerPlugin(record.id, archive.sha256);
      } else {
        this.activeServerPlugins.delete(record.id);
      }
      if (!deferCommit && outcome.dirtyDrivers.size > 0) {
        try {
          this.commitDrivers(outcome.dirtyDrivers);
        } catch (error) {
          const rollbackDirty = new Set<PluginContributionDriver>();
          this.deactivatePluginAcrossDrivers(record.id, rollbackDirty);
          this.commitDrivers(rollbackDirty);
          const detail = errorMessage(error);
          outcome = {
            serverStatus: 'failed',
            hasPartialErrors: true,
            diagnostics: [
              ...outcome.diagnostics,
              {
                side: 'server',
                severity: 'error',
                code: 'CONTRIBUTION_ACTIVATION_FAILED',
                message: `Failed to commit gateway changes for plugin "${record.id}": ${detail}`,
                detail,
              },
            ],
            dirtyDrivers: new Set(),
          };
        }
      }
      if (outcome.serverStatus === 'active') {
        if (deferCommit) {
          activateStorage = prepared.activateStorage;
        } else {
          prepared.activateStorage();
        }
      }
    }

    const report = buildReport(record, {
      manifest,
      serverStatus: outcome.serverStatus,
      webStatus: webEval.status,
      hasPartialErrors: outcome.hasPartialErrors,
      inUse,
      diagnostics: [...webEval.diagnostics, ...outcome.diagnostics],
    });
    const evaluation = buildPersistedEvaluation(
      manifest,
      outcome.serverStatus,
      outcome.diagnostics,
      this.hostCompatTable,
    );

    return {
      report,
      evaluation,
      dirtyDrivers: outcome.dirtyDrivers,
      activateStorage,
    };
  }
}

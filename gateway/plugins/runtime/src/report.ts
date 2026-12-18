import {
  computePluginOverallStatus,
  computeServerCompatFingerprint,
  evaluateHostCompatSide,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  pluginManifestSchema,
  readUnsupportedManifestSchemaVersion,
  type HostCompatTable,
  type PluginDiagnosticItem,
  type PluginManifest,
  type PluginOverallStatus,
  type PluginRuntimeReport,
  type PluginServerStatus,
  type PluginUsageRef,
  type PluginWebStatus,
} from '@floway-dev/gateway-plugins-shared';
import type { StoredPluginRecord, StoredPluginServerEvaluation } from '@floway-dev/gateway-repo';

export interface ReportMetadata {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const parseStoredManifest = (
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

const isDiagnosticItem = (value: unknown): value is PluginDiagnosticItem => {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (item.side === 'server' || item.side === 'web')
    && (item.severity === 'error' || item.severity === 'warning')
    && typeof item.code === 'string'
    && typeof item.message === 'string';
};

export const parsePersistedServerDiagnostics = (json: string | null): readonly PluginDiagnosticItem[] => {
  if (json === null) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isDiagnosticItem);
  } catch {
    return [];
  }
};

// Tier 2 archive-level static audit failures (e.g. DISALLOWED_IMPORT, syntax
// error, top-level await, invalid locale JSON) persist `serverStatus = 'incompatible'`
// with a `null` host-compat fingerprint so they stay incompatible across restarts
// regardless of host contract changes.
export const isArchiveLevelIncompatible = (record: StoredPluginRecord): boolean =>
  record.serverStatus === 'incompatible' && record.serverCompatFingerprint === null;

const diagnosticKey = (item: PluginDiagnosticItem): string =>
  `${item.side}\0${item.severity}\0${item.code}\0${item.packageName ?? ''}\0${item.symbolName ?? ''}\0${item.message}\0${item.detail ?? ''}`;

const mergeDiagnostics = (
  primary: readonly PluginDiagnosticItem[],
  secondary: readonly PluginDiagnosticItem[],
): readonly PluginDiagnosticItem[] => {
  if (secondary.length === 0) return primary;
  if (primary.length === 0) return secondary;
  const seen = new Set(primary.map(diagnosticKey));
  const merged = [...primary];
  for (const item of secondary) {
    const key = diagnosticKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
};

export const evaluateWebStatus = (
  enabled: boolean,
  manifest: PluginManifest,
  hostCompatTable: HostCompatTable,
  persistedArchiveDiagnostics: readonly PluginDiagnosticItem[] = [],
): { readonly status: PluginWebStatus; readonly diagnostics: readonly PluginDiagnosticItem[] } => {
  if (manifest.web === undefined) {
    return { status: 'not-provided', diagnostics: [] };
  }
  const compatDiagnostics = evaluateHostCompatSide('web', manifest.hostCompat, hostCompatTable);
  const webArchiveDiagnostics = persistedArchiveDiagnostics.filter(item => item.side === 'web');
  const diagnostics = mergeDiagnostics(compatDiagnostics, webArchiveDiagnostics);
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

export const reconcileStoredServerStatus = (
  record: StoredPluginRecord,
  manifest: PluginManifest,
  hostCompatTable: HostCompatTable,
): { readonly serverStatus: PluginServerStatus; readonly diagnostics: readonly PluginDiagnosticItem[] } => {
  if (manifest.server === undefined) {
    return { serverStatus: 'not-provided', diagnostics: [] };
  }

  const liveStaticDiags = evaluateHostCompatSide('server', manifest.hostCompat, hostCompatTable);
  const archiveIncompatible = isArchiveLevelIncompatible(record);
  const persistedServerDiags = parsePersistedServerDiagnostics(record.serverDiagnosticsJson)
    .filter(item => item.side === 'server');

  if (!record.enabled) {
    return {
      serverStatus: 'disabled',
      diagnostics: archiveIncompatible ? mergeDiagnostics(liveStaticDiags, persistedServerDiags) : liveStaticDiags,
    };
  }

  if (liveStaticDiags.some(item => item.severity === 'error')) {
    return { serverStatus: 'incompatible', diagnostics: liveStaticDiags };
  }

  if (archiveIncompatible) {
    return {
      serverStatus: 'incompatible',
      diagnostics: mergeDiagnostics(liveStaticDiags, persistedServerDiags),
    };
  }

  const currentFingerprint = computeServerCompatFingerprint(manifest.hostCompat, hostCompatTable);
  if (record.serverStatus !== null && record.serverCompatFingerprint === currentFingerprint) {
    return {
      serverStatus: record.serverStatus,
      diagnostics: mergeDiagnostics(liveStaticDiags, persistedServerDiags),
    };
  }

  return { serverStatus: 'standby', diagnostics: liveStaticDiags };
};

export const buildReport = (
  meta: ReportMetadata,
  fields: {
    readonly manifest: PluginManifest | null;
    readonly serverStatus: PluginServerStatus;
    readonly webStatus: PluginWebStatus;
    readonly status?: PluginOverallStatus;
    readonly hasPartialErrors?: boolean;
    readonly inUse?: readonly PluginUsageRef[];
    readonly diagnostics?: readonly PluginDiagnosticItem[];
  },
): PluginRuntimeReport => {
  const diagnostics = fields.diagnostics ?? [];
  const hasPartialErrors = fields.hasPartialErrors
    ?? ((fields.serverStatus === 'active' || fields.serverStatus === 'standby')
      && diagnostics.some(item => item.side === 'server' && item.severity === 'error'));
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
      hasPartialErrors,
    ),
    inUse: fields.inUse ?? [],
    diagnostics,
  };
};

export const buildStoredReport = (
  record: StoredPluginRecord,
  hostCompatTable: HostCompatTable,
  inUse: readonly PluginUsageRef[],
): PluginRuntimeReport => {
  const parsed = parseStoredManifest(record.manifestJson);
  const { manifest } = parsed;
  if (manifest === null) {
    const persisted = parsePersistedServerDiagnostics(record.serverDiagnosticsJson);
    const diagnostics = persisted.length > 0 ? persisted : parsed.diagnostics;
    return buildReport(record, {
      manifest: null,
      serverStatus: record.enabled ? 'incompatible' : 'disabled',
      webStatus: 'not-provided',
      inUse,
      diagnostics,
    });
  }

  if (isArchiveLevelIncompatible(record)) {
    const persisted = parsePersistedServerDiagnostics(record.serverDiagnosticsJson);
    const liveWebDiags = manifest.web !== undefined
      ? evaluateHostCompatSide('web', manifest.hostCompat, hostCompatTable)
      : [];
    const liveServerDiags = manifest.server !== undefined
      ? evaluateHostCompatSide('server', manifest.hostCompat, hostCompatTable)
      : [];
    const diagnostics = mergeDiagnostics([...liveWebDiags, ...liveServerDiags], persisted);
    if (!record.enabled) {
      return buildReport(record, {
        manifest,
        serverStatus: manifest.server !== undefined ? 'disabled' : 'not-provided',
        webStatus: manifest.web !== undefined ? 'disabled' : 'not-provided',
        status: 'disabled',
        inUse,
        diagnostics,
      });
    }
    return buildReport(record, {
      manifest,
      serverStatus: manifest.server !== undefined ? 'incompatible' : 'not-provided',
      webStatus: manifest.web !== undefined ? 'incompatible' : 'not-provided',
      status: 'incompatible',
      inUse,
      diagnostics,
    });
  }

  const webEval = evaluateWebStatus(record.enabled, manifest, hostCompatTable);
  const serverEval = reconcileStoredServerStatus(record, manifest, hostCompatTable);

  return buildReport(record, {
    manifest,
    serverStatus: serverEval.serverStatus,
    webStatus: webEval.status,
    inUse,
    diagnostics: [...webEval.diagnostics, ...serverEval.diagnostics],
  });
};

export const sameStoredServerEvaluation = (
  left: StoredPluginServerEvaluation,
  right: StoredPluginServerEvaluation,
): boolean =>
  left.serverStatus === right.serverStatus
  && left.serverDiagnosticsJson === right.serverDiagnosticsJson
  && left.serverCompatFingerprint === right.serverCompatFingerprint;

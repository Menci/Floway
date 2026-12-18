import {
  computePluginOverallStatus,
  computeServerCompatFingerprint,
  evaluateHostCompatSide,
  mergePluginDiagnostics,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  pluginManifestSchema,
  readUnsupportedManifestSchemaVersion,
  type HostCompatTable,
  type PluginDiagnosticItem,
  type PluginManifest,
  type PluginRuntimeReport,
  type PluginServerStatus,
  type PluginUsageRef,
  type PluginWebStatus,
} from '@floway-dev/gateway-plugins-shared';
import type { StoredPluginRecord } from '@floway-dev/gateway-repo';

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

const parsePersistedDiagnostics = (json: string | null): readonly PluginDiagnosticItem[] => {
  if (json === null) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isDiagnosticItem);
  } catch {
    return [];
  }
};

// Archive-level unpack/audit failures persist `serverStatus = 'incompatible'`
// with a `null` host-compat fingerprint so they stay incompatible across
// restarts regardless of host contract changes.
export const isArchiveLevelIncompatible = (record: StoredPluginRecord): boolean =>
  record.serverStatus === 'incompatible' && record.serverCompatFingerprint === null;

export const evaluateWebStatus = (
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

const reconcileStoredServerStatus = (
  record: StoredPluginRecord,
  manifest: PluginManifest,
  hostCompatTable: HostCompatTable,
): { readonly status: PluginServerStatus; readonly diagnostics: readonly PluginDiagnosticItem[] } => {
  if (manifest.server === undefined) {
    return { status: 'not-provided', diagnostics: [] };
  }

  const liveStaticDiags = evaluateHostCompatSide('server', manifest.hostCompat, hostCompatTable);

  if (!record.enabled) {
    return { status: 'disabled', diagnostics: liveStaticDiags };
  }

  if (liveStaticDiags.some(item => item.severity === 'error')) {
    return { status: 'incompatible', diagnostics: liveStaticDiags };
  }

  const currentFingerprint = computeServerCompatFingerprint(manifest.hostCompat, hostCompatTable);
  if (record.serverStatus !== null && record.serverCompatFingerprint === currentFingerprint) {
    const persistedServerDiags = parsePersistedDiagnostics(record.serverDiagnosticsJson)
      .filter(item => item.side === 'server');
    return {
      status: record.serverStatus,
      diagnostics: mergePluginDiagnostics(liveStaticDiags, persistedServerDiags),
    };
  }

  return { status: 'standby', diagnostics: liveStaticDiags };
};

export const buildReport = (
  meta: ReportMetadata,
  fields: {
    readonly manifest: PluginManifest | null;
    readonly serverStatus: PluginServerStatus;
    readonly webStatus: PluginWebStatus;
    readonly hasPartialErrors?: boolean;
    readonly inUse: readonly PluginUsageRef[];
    readonly diagnostics: readonly PluginDiagnosticItem[];
  },
): PluginRuntimeReport => {
  const hasPartialErrors = fields.hasPartialErrors
    ?? ((fields.serverStatus === 'active' || fields.serverStatus === 'standby')
      && fields.diagnostics.some(item => item.side === 'server' && item.severity === 'error'));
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
    status: computePluginOverallStatus(
      meta.enabled,
      fields.serverStatus,
      fields.webStatus,
      hasPartialErrors,
    ),
    inUse: fields.inUse,
    diagnostics: fields.diagnostics,
  };
};

export const buildArchiveIncompatibleReport = (
  meta: ReportMetadata,
  manifest: PluginManifest | null,
  diagnostics: readonly PluginDiagnosticItem[],
  inUse: readonly PluginUsageRef[],
): PluginRuntimeReport => {
  const serverStatus: PluginServerStatus = manifest !== null && manifest.server === undefined
    ? 'not-provided'
    : (meta.enabled ? 'incompatible' : 'disabled');
  const webStatus: PluginWebStatus = manifest?.web !== undefined
    ? (meta.enabled ? 'incompatible' : 'disabled')
    : 'not-provided';
  return buildReport(meta, {
    manifest,
    serverStatus,
    webStatus,
    inUse,
    diagnostics,
  });
};

export const buildLoadFailureReport = (
  meta: ReportMetadata,
  manifest: PluginManifest | null,
  diagnostics: readonly PluginDiagnosticItem[],
  inUse: readonly PluginUsageRef[],
): PluginRuntimeReport => {
  const serverStatus: PluginServerStatus = manifest !== null && manifest.server === undefined
    ? 'not-provided'
    : 'failed';
  const webStatus: PluginWebStatus = manifest?.web === undefined
    ? 'not-provided'
    : 'incompatible';
  return buildReport(meta, {
    manifest,
    serverStatus,
    webStatus,
    inUse,
    diagnostics,
  });
};

export const buildStoredReport = (
  record: StoredPluginRecord,
  hostCompatTable: HostCompatTable,
  inUse: readonly PluginUsageRef[],
): PluginRuntimeReport => {
  const parsed = parseStoredManifest(record.manifestJson);
  const { manifest } = parsed;
  if (manifest === null) {
    const persisted = parsePersistedDiagnostics(record.serverDiagnosticsJson);
    const diagnostics = persisted.length > 0 ? persisted : parsed.diagnostics;
    return buildArchiveIncompatibleReport(record, null, diagnostics, inUse);
  }

  if (isArchiveLevelIncompatible(record)) {
    const persisted = parsePersistedDiagnostics(record.serverDiagnosticsJson);
    const liveWebDiags = manifest.web !== undefined
      ? evaluateHostCompatSide('web', manifest.hostCompat, hostCompatTable)
      : [];
    const liveServerDiags = manifest.server !== undefined
      ? evaluateHostCompatSide('server', manifest.hostCompat, hostCompatTable)
      : [];
    const diagnostics = mergePluginDiagnostics([...liveWebDiags, ...liveServerDiags], persisted);
    return buildArchiveIncompatibleReport(record, manifest, diagnostics, inUse);
  }

  const webEval = evaluateWebStatus(record.enabled, manifest, hostCompatTable);
  const serverEval = reconcileStoredServerStatus(record, manifest, hostCompatTable);

  return buildReport(record, {
    manifest,
    serverStatus: serverEval.status,
    webStatus: webEval.status,
    inUse,
    diagnostics: [...webEval.diagnostics, ...serverEval.diagnostics],
  });
};

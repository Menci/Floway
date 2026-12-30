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

export const parseStoredManifest = (
  manifestJson: string,
): { readonly manifest: PluginManifest | null; readonly diagnostics: readonly PluginDiagnosticItem[] } => {
  const raw: unknown = JSON.parse(manifestJson);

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
    && typeof item.message === 'string'
    && (item.packageName === undefined || typeof item.packageName === 'string')
    && (item.symbolName === undefined || typeof item.symbolName === 'string')
    && (item.detail === undefined || typeof item.detail === 'string');
};

export const parsePersistedDiagnostics = (json: string | null): readonly PluginDiagnosticItem[] => {
  if (json === null) return [];
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed) || !parsed.every(isDiagnosticItem)) {
    throw new Error('Stored plugin diagnostics JSON must be an array of valid PluginDiagnosticItem entries.');
  }
  return parsed;
};

export const evaluateWebStatus = (
  enabled: boolean,
  manifest: PluginManifest,
  hostCompatTable: HostCompatTable,
): { readonly status: PluginWebStatus; readonly diagnostics: readonly PluginDiagnosticItem[] } => {
  if (manifest.web === undefined) {
    return { status: 'not-provided', diagnostics: [] };
  }
  const diagnostics = evaluateHostCompatSide('web', manifest.hostCompat, hostCompatTable, manifest.internalHostModules);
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

  const liveStaticDiags = evaluateHostCompatSide('server', manifest.hostCompat, hostCompatTable, manifest.internalHostModules);

  if (!record.enabled) {
    return { status: 'disabled', diagnostics: liveStaticDiags };
  }

  if (liveStaticDiags.some(item => item.severity === 'error')) {
    return { status: 'incompatible', diagnostics: liveStaticDiags };
  }

  const currentFingerprint = computeServerCompatFingerprint(manifest.hostCompat, hostCompatTable, manifest.internalHostModules);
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
    const persisted = parsePersistedDiagnostics(record.archiveDiagnosticsJson);
    const diagnostics = persisted.length > 0 ? persisted : parsed.diagnostics;
    return buildArchiveIncompatibleReport(record, null, diagnostics, inUse);
  }

  if (record.archiveIncompatible) {
    const persisted = parsePersistedDiagnostics(record.archiveDiagnosticsJson);
    const liveWebDiags = manifest.web !== undefined
      ? evaluateHostCompatSide('web', manifest.hostCompat, hostCompatTable, manifest.internalHostModules)
      : [];
    const liveServerDiags = manifest.server !== undefined
      ? evaluateHostCompatSide('server', manifest.hostCompat, hostCompatTable, manifest.internalHostModules)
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

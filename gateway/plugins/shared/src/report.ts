import type { PluginContributions, PluginManifest } from './manifest.ts';

export type PluginSide = 'server' | 'web';

export type PluginDiagnosticSeverity = 'error' | 'warning';

export type PluginDiagnosticCode =
  | 'UNSUPPORTED_MANIFEST_SCHEMA'
  | 'CONTRACT_EPOCH_MISMATCH'
  | 'MISSING_HOST_PACKAGE'
  | 'MISSING_HOST_SYMBOL'
  | 'HOST_SYMBOL_SIGNATURE_CHANGED'
  | 'UNDECLARED_INTERNAL_HOST_MODULE'
  | 'DISALLOWED_IMPORT'
  | 'LOAD_THROW'
  | 'SETUP_THROW'
  | 'CONTRIBUTION_ACTIVATION_FAILED'
  | 'WEB_RENDER_CRASH';

export interface PluginDiagnosticItem {
  readonly side: PluginSide;
  readonly severity: PluginDiagnosticSeverity;
  readonly code: PluginDiagnosticCode;
  readonly message: string;
  readonly packageName?: string;
  readonly symbolName?: string;
  readonly detail?: string;
}

export interface PluginUsageRef {
  readonly contributionType: string;
  readonly contributionId: string;
  readonly resourceId: string;
  readonly resourceName: string;
}

export type PluginServerStatus =
  | 'active'
  | 'standby'
  | 'disabled'
  | 'incompatible'
  | 'failed'
  | 'not-provided';

export type PluginWebStatus =
  | 'compatible'
  | 'warning'
  | 'incompatible'
  | 'disabled'
  | 'not-provided';

export type PluginOverallStatus =
  | 'active'
  | 'partial'
  | 'incompatible'
  | 'disabled';

export interface PluginRuntimeReport {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly manifest: PluginManifest | null;
  readonly serverStatus: PluginServerStatus;
  readonly webStatus: PluginWebStatus;
  readonly status: PluginOverallStatus;
  readonly inUse: readonly PluginUsageRef[];
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export interface PluginWebRuntimeEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly status: PluginWebStatus;
  readonly serverStatus: PluginServerStatus;
  readonly contributions: PluginContributions;
  readonly entryUrl: string | null;
  readonly styleUrls: readonly string[];
  readonly localeUrls: Readonly<Record<string, string>>;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export interface PluginWebRuntimeResponse {
  readonly plugins: readonly PluginWebRuntimeEntry[];
}

const isSamePluginDiagnostic = (left: PluginDiagnosticItem, right: PluginDiagnosticItem): boolean =>
  left.side === right.side
  && left.severity === right.severity
  && left.code === right.code
  && left.message === right.message
  && left.packageName === right.packageName
  && left.symbolName === right.symbolName
  && left.detail === right.detail;

export const arePluginDiagnosticsEqual = (
  left: readonly PluginDiagnosticItem[],
  right: readonly PluginDiagnosticItem[],
): boolean =>
  left.length === right.length && left.every((item, index) => isSamePluginDiagnostic(item, right[index]!));

export const mergePluginDiagnostics = (
  primary: readonly PluginDiagnosticItem[],
  secondary: readonly PluginDiagnosticItem[],
): readonly PluginDiagnosticItem[] => {
  if (secondary.length === 0) return primary;
  if (primary.length === 0) return secondary;
  const merged = [...primary];
  for (const item of secondary) {
    if (!merged.some(existing => isSamePluginDiagnostic(existing, item))) {
      merged.push(item);
    }
  }
  return merged;
};

export const computePluginOverallStatus = (
  enabled: boolean,
  serverStatus: PluginServerStatus,
  webStatus: PluginWebStatus,
  hasPartialContributionErrors: boolean,
): PluginOverallStatus => {
  if (!enabled) return 'disabled';
  const serverProvided = serverStatus !== 'not-provided';
  const webProvided = webStatus !== 'not-provided';
  const serverHealthy = serverStatus === 'active' || serverStatus === 'standby';
  const webHealthy = webStatus === 'compatible' || webStatus === 'warning';

  const healthyCount = (serverProvided && serverHealthy ? 1 : 0) + (webProvided && webHealthy ? 1 : 0);
  const brokenCount = (serverProvided && !serverHealthy ? 1 : 0) + (webProvided && !webHealthy ? 1 : 0);

  if (healthyCount > 0 && brokenCount === 0) return hasPartialContributionErrors ? 'partial' : 'active';
  if (healthyCount > 0 && brokenCount > 0) return 'partial';
  return 'incompatible';
};

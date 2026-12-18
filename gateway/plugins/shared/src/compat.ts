import type { PluginContributions, PluginHostCompat, PluginManifest } from './manifest.ts';

export type PluginSide = 'server' | 'web';

export interface HostCompatTable {
  readonly hostContractEpoch: number;
  readonly packages: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export type PluginDiagnosticSeverity = 'error' | 'warning';

export type PluginDiagnosticCode =
  | 'UNSUPPORTED_MANIFEST_SCHEMA'
  | 'CONTRACT_EPOCH_MISMATCH'
  | 'MISSING_HOST_PACKAGE'
  | 'MISSING_HOST_SYMBOL'
  | 'HOST_SYMBOL_SIGNATURE_CHANGED'
  | 'DISALLOWED_IMPORT'
  | 'LOAD_THROW'
  | 'SETUP_THROW'
  | 'PIPELINE_COMPILE_FAILED'
  | 'CONTROL_PLANE_ROUTES_FAILED'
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
  readonly kind: 'upstream';
  readonly upstreamId: string;
  readonly upstreamName: string;
  readonly upstreamKind: string;
}

export interface PluginBrokenContribution {
  readonly kind: 'upstream';
  readonly upstreamKind: string;
  readonly displayName: string;
  readonly reason: string;
}

export type PluginServerStatus =
  | 'active'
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
  readonly overridesBuiltins: readonly string[];
  readonly inUse: readonly PluginUsageRef[];
  readonly brokenContributions: readonly PluginBrokenContribution[];
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export interface PluginWebRuntimeEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly status: PluginWebStatus;
  readonly contributions: PluginContributions;
  readonly entryUrl: string | null;
  readonly styleUrls: readonly string[];
  readonly localeUrls: Readonly<Record<string, string>>;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export interface PluginWebRuntimeResponse {
  readonly plugins: readonly PluginWebRuntimeEntry[];
}

export const evaluateHostCompatSide = (
  side: PluginSide,
  manifestCompat: PluginHostCompat,
  hostTable: HostCompatTable,
): readonly PluginDiagnosticItem[] => {
  const diagnostics: PluginDiagnosticItem[] = [];

  if (manifestCompat.hostContractEpoch !== hostTable.hostContractEpoch) {
    diagnostics.push({
      side,
      severity: 'error',
      code: 'CONTRACT_EPOCH_MISMATCH',
      message: `Plugin targets host contract epoch ${manifestCompat.hostContractEpoch}, but host requires epoch ${hostTable.hostContractEpoch}.`,
    });
  }

  const requiredPackages = manifestCompat[side];
  if (requiredPackages === undefined) return diagnostics;

  for (const [packageName, requiredSymbols] of Object.entries(requiredPackages)) {
    if (!Object.hasOwn(hostTable.packages, packageName)) {
      diagnostics.push({
        side,
        severity: 'error',
        code: 'MISSING_HOST_PACKAGE',
        packageName,
        message: `Host does not expose required ${side} package "${packageName}".`,
      });
      continue;
    }

    const hostSymbols = hostTable.packages[packageName]!;
    for (const [symbolName, expectedHash] of Object.entries(requiredSymbols)) {
      if (!Object.hasOwn(hostSymbols, symbolName)) {
        diagnostics.push({
          side,
          severity: 'error',
          code: 'MISSING_HOST_SYMBOL',
          packageName,
          symbolName,
          message: `Host package "${packageName}" does not export required symbol "${symbolName}".`,
        });
      } else if (hostSymbols[symbolName] !== expectedHash) {
        diagnostics.push({
          side,
          severity: 'warning',
          code: 'HOST_SYMBOL_SIGNATURE_CHANGED',
          packageName,
          symbolName,
          message: `Host symbol "${symbolName}" in "${packageName}" changed signature since this plugin was built.`,
          detail: `expected ${expectedHash}, host has ${hostSymbols[symbolName]!}`,
        });
      }
    }
  }

  return diagnostics;
};

export const computePluginOverallStatus = (
  enabled: boolean,
  serverStatus: PluginServerStatus,
  webStatus: PluginWebStatus,
  hasBrokenContributions = false,
): PluginOverallStatus => {
  if (!enabled) return 'disabled';
  const serverProvided = serverStatus !== 'not-provided';
  const webProvided = webStatus !== 'not-provided';
  const serverHealthy = serverStatus === 'active';
  const webHealthy = webStatus === 'compatible' || webStatus === 'warning';

  const healthyCount = (serverProvided && serverHealthy ? 1 : 0) + (webProvided && webHealthy ? 1 : 0);
  const brokenCount = (serverProvided && !serverHealthy ? 1 : 0) + (webProvided && !webHealthy ? 1 : 0);

  if (healthyCount > 0 && brokenCount === 0) return hasBrokenContributions ? 'partial' : 'active';
  if (healthyCount > 0 && brokenCount > 0) return 'partial';
  return 'incompatible';
};

import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { getDefaultHostCompatTable } from './host-compat-default.ts';
import { unpackAndAuditPluginArchive } from '@floway-dev/gateway-plugins/archive';
import {
  evaluateHostCompatSide,
  PLUGIN_ARCHIVE_EXTENSION,
  type HostCompatTable,
  type PluginDiagnosticItem,
  type PluginManifest,
} from '@floway-dev/gateway-plugins-shared';

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface CheckPluginArchiveOptions {
  readonly hostCompatTable?: HostCompatTable;
}

export interface PluginArchiveCheckResult {
  readonly ok: boolean;
  readonly manifest: PluginManifest | null;
  readonly archiveError: string | null;
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly files: readonly string[];
}

export const checkPluginArchive = async (
  archiveBytes: Uint8Array,
  options: CheckPluginArchiveOptions = {},
): Promise<PluginArchiveCheckResult> => {
  const unpacked = await unpackAndAuditPluginArchive(archiveBytes);
  if (!unpacked.ok) {
    const hasDiagnosticError = unpacked.diagnostics.some(diag => diag.severity === 'error');
    return {
      ok: false,
      manifest: unpacked.manifest,
      archiveError: hasDiagnosticError ? null : unpacked.error,
      diagnostics: [...unpacked.diagnostics],
      files: [],
    };
  }

  const { archive } = unpacked;
  const { manifest, entries } = archive;
  const files = [...entries.keys()].sort(compareCodeUnits);
  const hostTable = options.hostCompatTable ?? await getDefaultHostCompatTable();
  const diagnostics: PluginDiagnosticItem[] = [];

  if (manifest.server !== undefined) {
    diagnostics.push(...evaluateHostCompatSide('server', manifest.hostCompat, hostTable, manifest.internalHostModules));
  }

  if (manifest.web !== undefined) {
    diagnostics.push(...evaluateHostCompatSide('web', manifest.hostCompat, hostTable, manifest.internalHostModules));
  }

  const hasError = diagnostics.some(diag => diag.severity === 'error');

  return {
    ok: !hasError,
    manifest,
    archiveError: null,
    diagnostics,
    files,
  };
};

export const discoverSinglePluginArchive = (distDir: string = resolve('dist')): string => {
  const absDir = resolve(distDir);
  if (!existsSync(absDir)) {
    throw new Error(
      `No archive path provided and directory "${absDir}" does not exist. Build the plugin first or pass <file.flwplg>.`,
    );
  }
  const matches = readdirSync(absDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(PLUGIN_ARCHIVE_EXTENSION))
    .map(entry => entry.name)
    .sort(compareCodeUnits);

  if (matches.length === 0) {
    throw new Error(
      `No ${PLUGIN_ARCHIVE_EXTENSION} archive found in "${absDir}". Build the plugin first or pass <file.flwplg>.`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple ${PLUGIN_ARCHIVE_EXTENSION} archives found in "${absDir}": ${matches.join(', ')}. Pass the exact archive path explicitly.`,
    );
  }
  return join(absDir, matches[0]!);
};

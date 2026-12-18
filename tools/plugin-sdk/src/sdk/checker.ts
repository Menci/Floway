import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { UpstreamPluginContext } from './config.ts';
import { getDefaultHostCompatTable } from './host-compat-default.ts';
import { unpackAndAuditPluginArchive } from '@floway-dev/gateway-plugins/archive';
import {
  evaluateHostCompatSide,
  instantiatePluginFactory,
  PLUGIN_ARCHIVE_EXTENSION,
  type HostCompatTable,
  type HostImportFn,
  type PluginDiagnosticItem,
  type PluginManifest,
} from '@floway-dev/gateway-plugins-shared';

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface CheckPluginArchiveOptions {
  readonly hostCompatTable?: HostCompatTable;
  readonly serverHostImport?: HostImportFn;
}

export interface PluginArchiveCheckResult {
  readonly ok: boolean;
  readonly manifest: PluginManifest | null;
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly errors: readonly string[];
  readonly files: readonly string[];
}

const runServerRuntimeSmokeCheck = async (
  manifest: PluginManifest,
  serverSource: string,
  serverHostImport: HostImportFn,
): Promise<readonly PluginDiagnosticItem[]> => {
  const dataUrl = `data:text/javascript;base64,${Buffer.from(serverSource, 'utf8').toString('base64')}`;
  let pluginModule;
  try {
    const imported: unknown = await import(dataUrl);
    pluginModule = instantiatePluginFactory<UpstreamPluginContext<unknown>>(
      'server',
      manifest.id,
      imported,
      serverHostImport,
    );
  } catch (error) {
    const detail = errorMessage(error);
    return [{
      side: 'server',
      severity: 'error',
      code: 'LOAD_THROW',
      message: `Server plugin "${manifest.id}" failed to load: ${detail}`,
      detail,
    }];
  }

  const registeredKinds: string[] = [];
  const ctx: UpstreamPluginContext<unknown> = {
    pluginId: manifest.id,
    registerUpstream(registration) {
      const candidate = registration as { readonly kind?: unknown } | null;
      if (typeof candidate?.kind === 'string') {
        registeredKinds.push(candidate.kind);
      }
    },
  };

  try {
    await pluginModule.setup(ctx);
  } catch (error) {
    const detail = errorMessage(error);
    return [{
      side: 'server',
      severity: 'error',
      code: 'SETUP_THROW',
      message: `Server plugin "${manifest.id}" setup() threw: ${detail}`,
      detail,
    }];
  }

  const declaredKinds = new Set((manifest.contributions.upstreams ?? []).map(u => u.kind));
  const seenKinds = new Set(registeredKinds);
  const diagnostics: PluginDiagnosticItem[] = [];

  for (const kind of declaredKinds) {
    if (!seenKinds.has(kind)) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Server plugin "${manifest.id}" declared upstream "${kind}" in manifest.json but did not register it during setup().`,
        detail: kind,
      });
    }
  }
  for (const kind of seenKinds) {
    if (!declaredKinds.has(kind)) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Server plugin "${manifest.id}" registered undeclared upstream "${kind}" during setup().`,
        detail: kind,
      });
    }
  }

  return diagnostics;
};

export const checkPluginArchive = async (
  archiveBytes: Uint8Array,
  options: CheckPluginArchiveOptions = {},
): Promise<PluginArchiveCheckResult> => {
  const unpacked = await unpackAndAuditPluginArchive(archiveBytes);
  if (!unpacked.ok) {
    const diagnostics = [...unpacked.diagnostics];
    const errorMessages = diagnostics
      .filter(diag => diag.severity === 'error')
      .map(diag => diag.message);
    if (errorMessages.length === 0) {
      errorMessages.push(unpacked.error);
    }
    return {
      ok: false,
      manifest: unpacked.manifest ?? null,
      diagnostics,
      errors: errorMessages,
      files: [],
    };
  }

  const { archive } = unpacked;
  const { manifest, entries } = archive;
  const files = [...entries.keys()].sort(compareCodeUnits);
  const hostTable = options.hostCompatTable ?? await getDefaultHostCompatTable();
  const diagnostics: PluginDiagnosticItem[] = [];
  const errors: string[] = [];

  if (manifest.server !== undefined) {
    const serverCompat = evaluateHostCompatSide('server', manifest.hostCompat, hostTable);
    diagnostics.push(...serverCompat);
    for (const diag of serverCompat) {
      if (diag.severity === 'error') errors.push(diag.message);
    }
  }

  if (manifest.web !== undefined) {
    const webCompat = evaluateHostCompatSide('web', manifest.hostCompat, hostTable);
    diagnostics.push(...webCompat);
    for (const diag of webCompat) {
      if (diag.severity === 'error') errors.push(diag.message);
    }
  }

  const hasServerCompatError = diagnostics.some(diag => diag.side === 'server' && diag.severity === 'error');
  if (
    options.serverHostImport !== undefined
    && manifest.server !== undefined
    && archive.serverSource !== undefined
    && !hasServerCompatError
  ) {
    const smokeDiagnostics = await runServerRuntimeSmokeCheck(
      manifest,
      archive.serverSource,
      options.serverHostImport,
    );
    diagnostics.push(...smokeDiagnostics);
    for (const diag of smokeDiagnostics) {
      if (diag.severity === 'error') errors.push(diag.message);
    }
  }

  return {
    ok: errors.length === 0,
    manifest,
    diagnostics,
    errors,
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

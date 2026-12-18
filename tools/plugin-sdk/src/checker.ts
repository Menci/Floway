import { strFromU8, unzipSync } from 'fflate';

import { scanPluginEntryModule } from '@floway-dev/gateway-plugins/archive';
import {
  evaluateServerModuleExportWithSval,
  evaluateServerPluginWithSval,
  HOST_SERVER_IMPORT,
} from '@floway-dev/gateway-plugins/sval';
import {
  evaluateHostCompatSide,
  HOST_COMPAT_TABLE,
  isValidPluginArchivePath,
  parsePluginManifest,
  type HostCompatTable,
  type HostImportFn,
  type PluginDiagnosticItem,
  type PluginManifest,
  type PluginSide,
} from '@floway-dev/gateway-plugins-shared';

export interface PluginArchiveCheckOptions {
  /**
   * Host import resolver used when validating the server entry in `sval`.
   * Defaults to the live in-tree host server modules; pass `null` (or when
   * host compatibility checks fail) to validate module evaluation without
   * invoking the default factory.
   */
  readonly serverHostImport?: HostImportFn | null;
}

export interface PluginArchiveCheckResult {
  readonly ok: boolean;
  readonly manifest: PluginManifest | null;
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly errors: readonly string[];
  readonly files: readonly string[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface AuditedSideSummary {
  readonly source: string;
  readonly hasStaticErrors: boolean;
  readonly hasDefaultFactory: boolean;
  readonly hasCompatError: boolean;
}

const auditAndEvaluateSide = (
  side: PluginSide,
  entryPath: string,
  entries: Readonly<Record<string, Uint8Array>>,
  manifest: PluginManifest,
  hostTable: HostCompatTable,
  diagnostics: PluginDiagnosticItem[],
  errors: string[],
): AuditedSideSummary | null => {
  if (!Object.hasOwn(entries, entryPath)) {
    errors.push(`Declared ${side} entry "${entryPath}" is missing from archive.`);
    return null;
  }

  const source = strFromU8(entries[entryPath]!);
  const scan = scanPluginEntryModule(entryPath, source);

  for (const syntaxError of scan.syntaxErrors) {
    const message = `Syntax error in ${entryPath}: ${syntaxError}`;
    errors.push(message);
    diagnostics.push({
      side,
      severity: 'error',
      code: 'LOAD_THROW',
      message,
      detail: syntaxError,
    });
  }

  for (const item of scan.disallowedImports) {
    errors.push(item.message);
    diagnostics.push({
      side,
      severity: 'error',
      code: 'DISALLOWED_IMPORT',
      message: item.message,
      ...(item.specifier !== undefined ? { packageName: item.specifier } : {}),
      detail: entryPath,
    });
  }

  const hasStaticErrors = scan.syntaxErrors.length > 0 || scan.disallowedImports.length > 0;
  if (!hasStaticErrors && !scan.hasDefaultFactory) {
    const message = `${side} bundle "${entryPath}" does not export a default factory function.`;
    errors.push(message);
    diagnostics.push({
      side,
      severity: 'error',
      code: 'LOAD_THROW',
      message,
    });
  }

  const compatDiagnostics = evaluateHostCompatSide(side, manifest.hostCompat, hostTable);
  let hasCompatError = false;
  for (const diag of compatDiagnostics) {
    diagnostics.push(diag);
    if (diag.severity === 'error') {
      hasCompatError = true;
      errors.push(diag.message);
    }
  }

  return {
    source,
    hasStaticErrors,
    hasDefaultFactory: scan.hasDefaultFactory,
    hasCompatError,
  };
};

export const checkPluginArchive = (
  archiveBytes: Uint8Array,
  hostTable: HostCompatTable = HOST_COMPAT_TABLE,
  options: PluginArchiveCheckOptions = {},
): PluginArchiveCheckResult => {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(archiveBytes);
  } catch (error) {
    return {
      ok: false,
      manifest: null,
      diagnostics: [],
      errors: [`Invalid .flwplg ZIP archive: ${error instanceof Error ? error.message : String(error)}`],
      files: [],
    };
  }

  const files = Object.keys(entries).sort();
  const errors: string[] = [];
  const diagnostics: PluginDiagnosticItem[] = [];

  for (const entryPath of files) {
    if (!isValidPluginArchivePath(entryPath)) {
      errors.push(`Invalid archive entry path: "${entryPath}"`);
    }
  }

  if (!Object.hasOwn(entries, 'manifest.json')) {
    errors.push('Archive is missing required "manifest.json".');
    return { ok: false, manifest: null, diagnostics, errors, files };
  }

  let parsedRawManifest: unknown;
  try {
    parsedRawManifest = JSON.parse(strFromU8(entries['manifest.json']!));
  } catch (error) {
    errors.push(`Invalid JSON in manifest.json: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, manifest: null, diagnostics, errors, files };
  }

  let manifest: PluginManifest;
  try {
    manifest = parsePluginManifest(parsedRawManifest);
  } catch (error) {
    errors.push(`Invalid plugin manifest: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, manifest: null, diagnostics, errors, files };
  }

  const serverHostImport = options.serverHostImport === undefined
    ? HOST_SERVER_IMPORT
    : options.serverHostImport;

  if (manifest.server) {
    const serverAudit = auditAndEvaluateSide(
      'server',
      manifest.server.entry,
      entries,
      manifest,
      hostTable,
      diagnostics,
      errors,
    );
    if (serverAudit !== null && !serverAudit.hasStaticErrors && serverAudit.hasDefaultFactory) {
      try {
        if (!serverAudit.hasCompatError && serverHostImport !== null) {
          evaluateServerPluginWithSval({
            pluginId: manifest.id,
            source: serverAudit.source,
            hostImport: serverHostImport,
          });
        } else {
          evaluateServerModuleExportWithSval(manifest.id, serverAudit.source);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const message = `Workers sval runtime check failed for "${manifest.server.entry}": ${detail}`;
        errors.push(message);
        diagnostics.push({
          side: 'server',
          severity: 'error',
          code: 'LOAD_THROW',
          message,
          detail,
        });
      }
    }
  }

  if (manifest.web) {
    auditAndEvaluateSide(
      'web',
      manifest.web.entry,
      entries,
      manifest,
      hostTable,
      diagnostics,
      errors,
    );

    for (const stylePath of manifest.web.styles ?? []) {
      if (!Object.hasOwn(entries, stylePath)) {
        errors.push(`Declared web stylesheet "${stylePath}" is missing from archive.`);
      }
    }

    for (const [locale, localePath] of Object.entries(manifest.web.locales ?? {})) {
      if (!Object.hasOwn(entries, localePath)) {
        errors.push(`Declared web locale "${locale}" file "${localePath}" is missing from archive.`);
        continue;
      }
      try {
        const parsedLocale: unknown = JSON.parse(strFromU8(entries[localePath]!));
        if (!isPlainObject(parsedLocale)) {
          errors.push(`Declared web locale "${locale}" file "${localePath}" must contain a JSON object.`);
        }
      } catch (error) {
        errors.push(
          `Invalid JSON in web locale "${locale}" file "${localePath}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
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

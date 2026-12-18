import { strFromU8, unzipSync } from 'fflate';
import { parseSync } from 'oxc-parser';

import { auditPluginBundleJs } from './audit.ts';
import {
  evaluateHostCompatSide,
  HOST_COMPAT_TABLE,
  isValidPluginArchivePath,
  parsePluginManifest,
  type HostCompatTable,
  type PluginDiagnosticItem,
  type PluginManifest,
  type PluginSide,
} from '@floway-dev/gateway-plugins-shared';

export interface PluginArchiveCheckResult {
  readonly ok: boolean;
  readonly manifest: PluginManifest | null;
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly errors: readonly string[];
  readonly files: readonly string[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasDefaultFactoryFunction = (source: string, filename: string): boolean => {
  const parsed = parseSync(filename, source, { sourceType: 'module' });
  if (parsed.errors.length > 0) return false;
  return parsed.program.body.some(statement =>
    statement.type === 'ExportDefaultDeclaration'
    && (
      statement.declaration.type === 'ArrowFunctionExpression'
      || statement.declaration.type === 'FunctionExpression'
      || statement.declaration.type === 'FunctionDeclaration'
    ));
};

const auditAndEvaluateSide = (
  side: PluginSide,
  entryPath: string,
  entries: Readonly<Record<string, Uint8Array>>,
  manifest: PluginManifest,
  hostTable: HostCompatTable,
  diagnostics: PluginDiagnosticItem[],
  errors: string[],
): void => {
  if (!Object.hasOwn(entries, entryPath)) {
    errors.push(`Declared ${side} entry "${entryPath}" is missing from archive.`);
    return;
  }

  const source = strFromU8(entries[entryPath]!);
  const auditIssues = auditPluginBundleJs(source, entryPath);
  for (const issue of auditIssues) {
    errors.push(issue);
    diagnostics.push({
      side,
      severity: 'error',
      code: 'DISALLOWED_IMPORT',
      message: issue,
    });
  }

  if (auditIssues.length === 0 && !hasDefaultFactoryFunction(source, entryPath)) {
    const message = `${side} bundle "${entryPath}" does not export a default B2 factory function.`;
    errors.push(message);
    diagnostics.push({
      side,
      severity: 'error',
      code: 'LOAD_THROW',
      message,
    });
  }

  const compatDiagnostics = evaluateHostCompatSide(side, manifest.hostCompat, hostTable);
  for (const diag of compatDiagnostics) {
    diagnostics.push(diag);
    if (diag.severity === 'error') {
      errors.push(diag.message);
    }
  }
};

export const checkPluginArchive = (
  archiveBytes: Uint8Array,
  hostTable: HostCompatTable = HOST_COMPAT_TABLE,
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

  if (manifest.server) {
    auditAndEvaluateSide(
      'server',
      manifest.server.entry,
      entries,
      manifest,
      hostTable,
      diagnostics,
      errors,
    );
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
